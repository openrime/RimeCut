import { afterEach, describe, expect, test } from "bun:test";
import {
	agentToolToDefinition,
	createAgentRuntime,
	InMemoryArtifactStore,
	InMemoryLedger,
	InMemorySessionStore,
	registerLLMBackendFor,
	type AgentLLMConfig,
	type AgentRuntimeEvent,
	type StreamChunk,
} from "rimeagent";
import type { GpsPoint, TelemetryMeta } from "@rimecut/media-telemetry";
import { POST as webSearchProxyPost } from "@/app/api/ai/web-search/route";
import {
	asDurableTool,
	assembleAgentTools,
	isHostToolUndoable,
} from "@/lib/ai/agent-runtime";
import { filterAgentToolsForBudget } from "@/lib/ai/context/context-management";
import { buildTimelineContext } from "@/lib/ai/context/timeline-context";
import { createGetMediaGnssTool } from "@/lib/ai/tools/media/get-media-gnss";
import { createListMediaTool } from "@/lib/ai/tools/media/list-media";
import { createToolContext } from "@/lib/ai/tools/tool-context";
import { createWebSearchTool } from "@/lib/ai/tools/web/web-search";
import {
	executeWebSearch,
	isPrivateOrLoopbackHost,
	resolveProviderBaseUrl,
} from "@/lib/ai/web-search-client";
import { EditorCore } from "@/core";
import { useAISettingsStore } from "@/stores/ai-settings-store";
import { mt, videoElement, ZERO } from "@/test-utils/factories";

const originalAISettings = useAISettingsStore.getState();
const originalFetch = globalThis.fetch;

afterEach(() => {
	globalThis.fetch = originalFetch;
	useAISettingsStore.setState(originalAISettings);
	EditorCore.reset();
});

function mockFetch(
	handler: (url: URL, init?: RequestInit) => Promise<Response> | Response,
) {
	globalThis.fetch = Object.assign(
		async (input: RequestInfo | URL, init?: RequestInit) => {
			if (input === "/api/ai/web-search") {
				return webSearchProxyPost(
					new Request("http://localhost/api/ai/web-search", init),
				);
			}
			const url = new URL(
				typeof input === "string"
					? input
					: input instanceof URL
						? input.toString()
						: input.url,
			);
			return handler(url, init);
		},
		{ preconnect: originalFetch.preconnect },
	);
}

describe("web_search client, proxy, and BYOK providers", () => {
	test("auto mode resolves GNSS coordinates via Nominatim reverse geocoding and Wikipedia geosearch fallback", async () => {
		const requestedHosts: string[] = [];
		mockFetch((url) => {
			requestedHosts.push(`${url.hostname}${url.pathname}`);
			if (
				url.hostname === "nominatim.openstreetmap.org" &&
				url.pathname === "/reverse"
			) {
				expect(url.searchParams.get("lat")).toBe("35.360600");
				expect(url.searchParams.get("lon")).toBe("138.727400");
				return Response.json({
					name: "Mount Fuji",
					category: "natural",
					type: "peak",
					display_name: "Mount Fuji, Fujinomiya, Shizuoka Prefecture, Japan",
					address: {
						peak: "Mount Fuji",
						city: "Fujinomiya",
						state: "Shizuoka Prefecture",
						country: "Japan",
					},
					extratags: {
						ele: "3776",
						wikipedia: "en:Mount Fuji",
						wikidata: "Q39231",
					},
				});
			}
			if (url.hostname === "zh.wikipedia.org") {
				// Simulate empty primary-language geosearch to verify en.wikipedia.org fallback.
				return Response.json({ query: { pages: {} } });
			}
			if (url.hostname === "en.wikipedia.org") {
				return Response.json({
					query: {
						pages: {
							"101": {
								pageid: 101,
								title: "Mount Fuji",
								fullurl: "https://en.wikipedia.org/wiki/Mount_Fuji",
								extract: "Mount Fuji is an active stratovolcano on Honshu.",
								coordinates: [{ lat: 35.3606, lon: 138.7274 }],
							},
						},
					},
				});
			}
			return new Response("Unexpected URL", { status: 500 });
		});

		useAISettingsStore.setState({
			webSearchEnabled: true,
			webSearchProvider: "auto",
			webSearchBaseUrl: "",
			webSearchApiKey: "",
		});

		const tool = createWebSearchTool();
		expect(isHostToolUndoable("web_search")).toBe(false);
		const durable = asDurableTool(tool);
		const outcome = await durable.execute({
			latitude: 35.3606,
			longitude: 138.7274,
			radiusMeters: 3000,
			language: "zh-CN",
		});

		expect(outcome.receipt).toBeUndefined();
		expect(outcome.result.success).toBe(true);
		expect(outcome.result.message).toContain("Mount Fuji");
		expect(outcome.result.message).toContain("3776 m");
		expect(requestedHosts).toContain("zh.wikipedia.org/w/api.php");
		expect(requestedHosts).toContain("en.wikipedia.org/w/api.php");

		const data = outcome.result.data as {
			location?: {
				displayName: string;
				elevationMeters?: number;
				wikidata?: string;
			};
			results: Array<{ title: string; distanceMeters?: number }>;
		};
		expect(data.location?.displayName).toContain("Mount Fuji");
		expect(data.location?.elevationMeters).toBe(3776);
		expect(data.location?.wikidata).toBe("Q39231");
		expect(data.results[0]?.title).toBe("Mount Fuji");
		expect(data.results[0]?.distanceMeters).toBe(0);
	});

	test("supports Tavily, Bocha, Brave, Serper, Exa, and SearXNG adapters with domain filtering", async () => {
		// 1. Tavily + GNSS context enrichment
		const tavilyResponse = await executeWebSearch(
			{
				query: "climbing season",
				latitude: 35.3606,
				longitude: 138.7274,
				includeDomains: ["japan.travel"],
				maxResults: 3,
			},
			{
				enabled: true,
				provider: "tavily",
				baseUrl: "https://api.tavily.com",
				apiKey: "tvly-secret",
			},
			{
				fetchFn: (async (input: RequestInfo | URL, init?: RequestInit) => {
					const url = new URL(input.toString());
					if (url.hostname === "nominatim.openstreetmap.org") {
						return Response.json({
							name: "Mount Fuji",
							display_name: "Mount Fuji, Shizuoka, Japan",
						});
					}
					if (url.hostname.endsWith("wikipedia.org")) {
						return Response.json({ query: { pages: {} } });
					}
					expect(url.toString()).toBe("https://api.tavily.com/search");
					expect(new Headers(init?.headers).get("authorization")).toBe(
						"Bearer tvly-secret",
					);
					const body = JSON.parse(String(init?.body)) as {
						query: string;
						include_domains: string[];
					};
					expect(body.query).toBe("Mount Fuji climbing season");
					expect(body.include_domains).toEqual(["japan.travel"]);
					return Response.json({
						answer:
							"Official climbing season runs from early July to early September.",
						results: [
							{
								title: "Climbing Mount Fuji",
								url: "https://www.japan.travel/en/fuji/",
								content: "Trails open in July.",
								score: 0.98,
							},
							{
								title: "Filtered Out Domain",
								url: "https://unrelated.example.com/fuji",
								content: "Should be filtered out.",
							},
						],
					});
				}) as unknown as typeof fetch,
			},
		);
		expect(tavilyResponse.answer).toContain("July");
		expect(tavilyResponse.results).toHaveLength(1);
		expect(tavilyResponse.results[0]?.url).toBe(
			"https://www.japan.travel/en/fuji/",
		);

		// 2. Bocha
		const bochaResponse = await executeWebSearch(
			{ query: "西湖断桥 历史", maxResults: 2 },
			{
				enabled: true,
				provider: "bocha",
				baseUrl: "https://api.bochaai.com/v1",
				apiKey: "sk-bocha",
			},
			{
				fetchFn: (async (input: RequestInfo | URL, init?: RequestInit) => {
					expect(input.toString()).toBe(
						"https://api.bochaai.com/v1/web-search",
					);
					expect(new Headers(init?.headers).get("authorization")).toBe(
						"Bearer sk-bocha",
					);
					return Response.json({
						data: {
							webPages: {
								value: [
									{
										name: "断桥残雪 - 杭州西湖",
										url: "https://hz.example.cn/duanqiao",
										summary: "西湖十景之一。",
										siteName: "杭州文旅",
									},
								],
							},
						},
					});
				}) as unknown as typeof fetch,
			},
		);
		expect(bochaResponse.results[0]?.title).toBe("断桥残雪 - 杭州西湖");
		expect(bochaResponse.results[0]?.source).toBe("杭州文旅");

		// 3. Brave
		const braveResponse = await executeWebSearch(
			{ query: "OpenStreetMap", maxResults: 2 },
			{
				enabled: true,
				provider: "brave",
				baseUrl: "https://api.search.brave.com/res/v1",
				apiKey: "bsa-key",
			},
			{
				fetchFn: (async (input: RequestInfo | URL, init?: RequestInit) => {
					const url = new URL(input.toString());
					expect(url.pathname).toBe("/res/v1/web/search");
					expect(new Headers(init?.headers).get("x-subscription-token")).toBe(
						"bsa-key",
					);
					return Response.json({
						web: {
							results: [
								{
									title: "OpenStreetMap",
									url: "https://www.openstreetmap.org",
									description: "Collaborative world map.",
								},
							],
						},
					});
				}) as unknown as typeof fetch,
			},
		);
		expect(braveResponse.results[0]?.title).toBe("OpenStreetMap");

		// 4. Serper
		const serperResponse = await executeWebSearch(
			{ query: "Tokyo Tower height" },
			{
				enabled: true,
				provider: "serper",
				baseUrl: "https://google.serper.dev",
				apiKey: "serper-key",
			},
			{
				fetchFn: (async (_input: RequestInfo | URL, init?: RequestInit) => {
					expect(new Headers(init?.headers).get("x-api-key")).toBe(
						"serper-key",
					);
					return Response.json({
						answerBox: { answer: "333 meters" },
						organic: [
							{
								title: "Tokyo Tower",
								link: "https://www.tokyotower.co.jp/en/",
								snippet: "Communications and observation tower in Shiba-koen.",
							},
						],
					});
				}) as unknown as typeof fetch,
			},
		);
		expect(serperResponse.answer).toBe("333 meters");
		expect(serperResponse.results[0]?.title).toBe("Tokyo Tower");

		// 5. Exa
		const exaResponse = await executeWebSearch(
			{ query: "stabilization algorithms" },
			{
				enabled: true,
				provider: "exa",
				baseUrl: "https://api.exa.ai",
				apiKey: "exa-key",
			},
			{
				fetchFn: (async (_input: RequestInfo | URL, init?: RequestInit) => {
					expect(new Headers(init?.headers).get("x-api-key")).toBe("exa-key");
					return Response.json({
						results: [
							{
								title: "Gyro Stabilization",
								url: "https://docs.gyroflow.xyz",
								text: "Quaternion complementary filter.",
								score: 0.91,
							},
						],
					});
				}) as unknown as typeof fetch,
			},
		);
		expect(exaResponse.results[0]?.source).toBe("Exa");

		// 6. SearXNG (local self-hosted allowed when private network is not blocked)
		const searxngResponse = await executeWebSearch(
			{ query: "webm codec" },
			{
				enabled: true,
				provider: "searxng",
				baseUrl: "http://localhost:8080",
				apiKey: "",
			},
			{
				fetchFn: (async (input: RequestInfo | URL) => {
					const url = new URL(input.toString());
					expect(url.origin).toBe("http://localhost:8080");
					expect(url.searchParams.get("format")).toBe("json");
					return Response.json({
						answers: ["WebM is an audiovisual media file format."],
						results: [
							{
								title: "WebM Project",
								url: "https://www.webmproject.org/",
								content: "Open, royalty-free media file format.",
								engine: "duckduckgo",
							},
						],
					});
				}) as unknown as typeof fetch,
			},
		);
		expect(searxngResponse.answer).toContain("WebM");
		expect(searxngResponse.results[0]?.source).toBe("SearXNG (duckduckgo)");
	});

	test("enforces disabled state, argument schemas, and proxy SSRF protections", async () => {
		const tool = createWebSearchTool();

		// Validation errors
		expect((await tool.execute({})).success).toBe(false);
		expect((await tool.execute({ latitude: 35.0 })).success).toBe(false);
		expect(
			(await tool.execute({ latitude: 95.0, longitude: 138.0 })).success,
		).toBe(false);
		expect(
			(await tool.execute({ query: "ok", unknownField: true })).success,
		).toBe(false);

		// Disabled in settings
		useAISettingsStore.setState({ webSearchEnabled: false });
		const disabledRes = await tool.execute({ query: "Mount Fuji" });
		expect(disabledRes.success).toBe(false);
		expect(disabledRes.message).toContain("disabled");

		// Missing API key on hosted provider
		useAISettingsStore.setState({
			webSearchEnabled: true,
			webSearchProvider: "tavily",
			webSearchApiKey: "",
		});
		const missingKeyRes = await webSearchProxyPost(
			new Request("http://localhost/api/ai/web-search", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					request: { query: "test" },
					config: useAISettingsStore.getState().getWebSearchConfig(),
				}),
			}),
		);
		expect(missingKeyRes.status).toBe(400);

		// SSRF checks on Next.js proxy route
		expect(isPrivateOrLoopbackHost("127.0.0.1")).toBe(true);
		expect(isPrivateOrLoopbackHost("169.254.169.254")).toBe(true);
		expect(isPrivateOrLoopbackHost("192.168.1.50")).toBe(true);
		expect(isPrivateOrLoopbackHost("10.0.0.1")).toBe(true);
		expect(isPrivateOrLoopbackHost("172.20.0.1")).toBe(true);
		expect(isPrivateOrLoopbackHost("api.tavily.com")).toBe(false);

		expect(() =>
			resolveProviderBaseUrl("tavily", "http://api.tavily.com", {
				requireHttps: true,
			}),
		).toThrow(/https:\/\//);

		const ssrfMetadataRes = await webSearchProxyPost(
			new Request("http://localhost/api/ai/web-search", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					request: { query: "secret" },
					config: {
						enabled: true,
						provider: "searxng",
						baseUrl: "http://169.254.169.254/latest/meta-data",
						apiKey: "",
					},
				}),
			}),
		);
		expect(ssrfMetadataRes.status).toBe(400);

		const ssrfHostedPrivateRes = await webSearchProxyPost(
			new Request("http://localhost/api/ai/web-search", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					request: { query: "secret" },
					config: {
						enabled: true,
						provider: "tavily",
						baseUrl: "https://192.168.1.10/v1",
						apiKey: "tvly-key",
					},
				}),
			}),
		);
		expect(ssrfHostedPrivateRes.status).toBe(400);
	});
});

describe("get_media_gnss and GNSS→web_search agent workflow", () => {
	test("reads GNSS track with trim + retime mapping, lost-fix hold, list_media/timeline tags, and end-to-end runtime search", async () => {
		const mediaId = "media-gnss-fuji-001";
		const storedTracks = new Map<string, GpsPoint[]>([
			[
				mediaId,
				[
					// Out-of-order multi-chunk timestamps + lost-fix sentinel at 5s
					{
						timestamp_us: 0,
						lat: 35.36,
						lon: 138.72,
						alt: 3700,
						speed: 2.0,
						isAcquired: true,
					},
					{
						timestamp_us: 4_000_000,
						lat: 35.364,
						lon: 138.728,
						alt: 3740,
						speed: 4.0,
						isAcquired: true,
					},
					{
						timestamp_us: 2_000_000,
						lat: 35.362,
						lon: 138.724,
						alt: 3720,
						speed: 3.0,
						isAcquired: true,
					},
					{
						timestamp_us: 5_000_000,
						lat: 0,
						lon: 0,
						alt: 0,
						isAcquired: false,
					},
					{
						timestamp_us: 6_000_000,
						lat: 35.366,
						lon: 138.732,
						alt: 3760,
						speed: 5.0,
						isAcquired: true,
					},
				],
			],
		]);
		const storedMeta = new Map<string, TelemetryMeta>([
			[
				mediaId,
				{
					assetId: mediaId,
					cameraBrand: "GoPro",
					cameraModel: "HERO12 Black",
					gpsTimeBase: "source-video",
					hasImu: false,
					hasGps: true,
					hasExposure: false,
					hasQuaternions: false,
					hasStabilizationTargets: false,
					hasCurrentOrientations: false,
					hasLens: false,
				},
			],
		]);

		// Clip starts at timeline 10s (1,200,000 ticks), duration 2s (240,000 ticks),
		// trimStart 1s (120,000 ticks), 2x playback speed (retime.rate = 2).
		// At localTime = 1.0s (timelineTime = 11.0s), source time = 1.0s + 1.0s * 2 = 3.0s!
		// Interpolating between t=2s (35.362, 138.724, alt 3720) and t=4s (35.364, 138.728, alt 3740)
		// yields exact midpoint (35.363, 138.726, alt 3730).
		const clip = {
			...videoElement({
				id: "clip-fuji-12345678",
				name: "Fuji Ascent",
				mediaId,
				startTime: mt(10),
				duration: mt(2),
				trimStart: mt(1),
				trimEnd: ZERO,
			}),
			retime: { rate: 2 },
		};

		const fakeAssets = [
			{
				id: mediaId,
				name: "GH010099.MP4",
				type: "video" as const,
				duration: 6,
				width: 3840,
				height: 2160,
				gps: {
					hasGps: true as const,
					sampleCount: 5,
					sampleRate: 1,
					bbox: {
						minLat: 35.36,
						maxLat: 35.366,
						minLon: 138.72,
						maxLon: 138.732,
					},
					durationSec: 6,
					cameraModel: "HERO12 Black",
					gpsTimeBase: "source-video" as const,
				},
			},
		];

		const fakeScene = {
			id: "scene-main-0001",
			name: "Main Scene",
			isMain: true,
			bookmarks: [],
			tracks: {
				main: {
					id: "track-main-0001",
					name: "Main",
					type: "video" as const,
					elements: [clip],
					transitions: [],
				},
				overlay: [],
				audio: [],
			},
		};

		const fakeEditor = {
			getHeadlessSession: () => null,
			media: {
				getAssets: () => fakeAssets,
				getOfflineAssets: () => [],
			},
			scenes: {
				getActiveScene: () => fakeScene,
				getActiveSceneOrNull: () => fakeScene,
			},
			project: {
				getActive: () => ({
					metadata: { id: "proj-gnss-1", name: "Fuji Project" },
					settings: {
						fps: { numerator: 30, denominator: 1 },
						canvasSize: { width: 1920, height: 1080 },
					},
				}),
			},
			playback: {
				getCurrentTime: () => 11 * 120_000,
			},
			timeline: {
				getTotalDuration: () => 12 * 120_000,
			},
			selection: {
				getSelectedElements: () => [],
			},
		};

		// Monkey-patch EditorCore.getInstance for timeline-context check.
		const origGetInstance = EditorCore.getInstance;
		EditorCore.getInstance = (() =>
			fakeEditor) as unknown as typeof EditorCore.getInstance;

		try {
			const timelineSummary = buildTimelineContext();
			expect(timelineSummary).toContain("gps");

			const toolCtx = createToolContext(() => EditorCore.getInstance());

			const listMediaRes = await createListMediaTool(toolCtx).execute({});
			expect(listMediaRes.success).toBe(true);
			expect(listMediaRes.message).toContain("GPS");

			const gnssTool = createGetMediaGnssTool(toolCtx, {
				loadGpsTrack: async (id) => storedTracks.get(id),
				loadTelemetryMeta: async (id) => storedMeta.get(id),
			});
			expect(isHostToolUndoable("get_media_gnss")).toBe(false);

			// 1. Sample at localTime = 1.0s (maps to sourceTime = 3.0s via trimStart=1s + rate=2x)
			const sampled = await asDurableTool(gnssTool).execute({
				elementId: clip.id,
				localTime: 1.0,
				maxWaypoints: 3,
			});
			expect(sampled.receipt).toBeUndefined();
			expect(sampled.result.success).toBe(true);
			const sampledData = sampled.result.data as {
				sampledAt: {
					sourceTimeSec: number;
					latitude: number;
					longitude: number;
					altitudeMeters?: number;
				};
				camera?: string;
				waypoints: unknown[];
			};
			expect(sampledData.sampledAt.sourceTimeSec).toBeCloseTo(3.0, 3);
			expect(sampledData.sampledAt.latitude).toBeCloseTo(35.363, 5);
			expect(sampledData.sampledAt.longitude).toBeCloseTo(138.726, 5);
			expect(sampledData.sampledAt.altitudeMeters).toBeCloseTo(3730, 1);
			expect(sampledData.camera).toBe("GoPro HERO12 Black");
			// Within the clip's trimmed+retimed source window [1.0s, 5.0s], only t=2s and t=4s are acquired fixes.
			expect(sampledData.waypoints.length).toBe(2);

			// 2. Sample inside lost-fix gap at source 5.2s (mediaId + localTime=5.2s) -> holds t=4s fix (35.364, 138.728), never (0, 0)!
			const lostFixHold = await gnssTool.execute({
				mediaId,
				localTime: 5.2,
				maxWaypoints: 3,
			});
			expect(lostFixHold.success).toBe(true);
			const holdData = lostFixHold.data as {
				sampledAt: { latitude: number; longitude: number };
				waypoints: unknown[];
			};
			expect(holdData.sampledAt.latitude).toBeCloseTo(35.364, 5);
			expect(holdData.sampledAt.longitude).toBeCloseTo(138.728, 5);
			expect(holdData.waypoints.length).toBe(3);

			// 3. Budget tool narrowing retains both get_media_gnss and web_search for GNSS geographic queries.
			const registeredDefs = assembleAgentTools().map((t) =>
				agentToolToDefinition(t),
			);
			const narrowed = filterAgentToolsForBudget(registeredDefs, {
				activeRoleId: "general",
				failures: [],
				userMessage: "根据这段视频的GNSS坐标搜索附近地标和地理信息",
				maxTokens: 2200,
			});
			expect(narrowed).toContain("get_media_gnss");
			expect(narrowed).toContain("web_search");

			// 4. End-to-end RimeAgent multi-step run: get_media_gnss -> web_search -> final answer.
			mockFetch((url) => {
				if (url.hostname === "nominatim.openstreetmap.org") {
					return Response.json({
						name: "Mount Fuji Summit Trail",
						display_name:
							"Mount Fuji Summit Trail, Fujinomiya, Shizuoka Prefecture, Japan",
						extratags: { ele: "3730" },
					});
				}
				return Response.json({
					query: {
						pages: {
							"1": {
								pageid: 1,
								title: "Fujinomiya Trail",
								fullurl: "https://en.wikipedia.org/wiki/Mount_Fuji",
								extract:
									"Popular ascent route on the southern slope of Mount Fuji.",
								coordinates: [{ lat: 35.363, lon: 138.726 }],
							},
						},
					},
				});
			});

			const llmUrl = "http://gnss-websearch-e2e.invalid/v1";
			useAISettingsStore.setState({
				llmProvider: "custom",
				llmBaseUrl: llmUrl,
				llmApiKey: "test-key",
				llmModel: "custom-model",
				webSearchEnabled: true,
				webSearchProvider: "auto",
			});

			let step = 0;
			let observedLat = 0;
			let observedLon = 0;
			const disposeBackend = registerLLMBackendFor(
				(cfg: AgentLLMConfig) => cfg.baseUrl === llmUrl,
				{
					type: "gnss-websearch-e2e",
					async *streamChat(_cfg, messages): AsyncGenerator<StreamChunk> {
						step++;
						if (step === 1) {
							yield {
								type: "tool_calls_complete",
								toolCalls: [
									{
										id: "call-gnss-1",
										type: "function",
										function: {
											name: "get_media_gnss",
											arguments: JSON.stringify({}),
										},
									},
								],
							};
							yield { type: "done" };
							return;
						}
						if (step === 2) {
							const toolMsg = messages.find(
								(m) => m.role === "tool" && m.tool_call_id === "call-gnss-1",
							);
							const parsedTool = JSON.parse(
								String(toolMsg?.content ?? "{}"),
							) as {
								data: { sampledAt: { latitude: number; longitude: number } };
							};
							observedLat = parsedTool.data.sampledAt.latitude;
							observedLon = parsedTool.data.sampledAt.longitude;
							yield {
								type: "tool_calls_complete",
								toolCalls: [
									{
										id: "call-websearch-2",
										type: "function",
										function: {
											name: "web_search",
											arguments: JSON.stringify({
												latitude: observedLat,
												longitude: observedLon,
											}),
										},
									},
								],
							};
							yield { type: "done" };
							return;
						}
						const searchMsg = messages.find(
							(m) => m.role === "tool" && m.tool_call_id === "call-websearch-2",
						);
						expect(String(searchMsg?.content)).toContain(
							"Mount Fuji Summit Trail",
						);
						yield {
							type: "content_delta",
							delta: "这段视频拍摄于日本静冈县富士宫登山道（海拔约 3730 米）。",
						};
						yield { type: "done" };
					},
				},
			);

			try {
				const runtime = createAgentRuntime({
					sessionId: "gnss-websearch-session",
					sessionStore: new InMemorySessionStore(),
					artifactStore: new InMemoryArtifactStore(),
					ledger: new InMemoryLedger(),
					llmConfig: {
						provider: "custom",
						baseUrl: llmUrl,
						apiKey: "test-key",
						model: "custom-model",
					},
					expertRoleId: "general",
					tools: [
						asDurableTool(gnssTool),
						asDurableTool(createWebSearchTool()),
					],
				});

				const events: AgentRuntimeEvent[] = [];
				for await (const ev of runtime.run(
					"帮我根据GNSS看看这段视频在哪拍的",
				)) {
					events.push(ev);
				}
				expect(events.at(-1)?.type).toBe("run_completed");
				expect(step).toBe(3);
				expect(observedLat).toBeCloseTo(35.363, 5);
				expect(observedLon).toBeCloseTo(138.726, 5);
			} finally {
				disposeBackend();
			}
		} finally {
			EditorCore.getInstance = origGetInstance;
		}
	});
});
