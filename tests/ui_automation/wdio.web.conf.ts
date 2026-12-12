import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { ciChromeProfileArgs } from "../../scripts/ci-chrome-profile.mjs";
import { config as shared } from "./wdio.conf";

const browserVersion = "152.0.7977.75";
const binary = process.env.RIMECUT_CHROME_BINARY;
if (!binary)
	throw new Error(
		"RIMECUT_CHROME_BINARY must name the pinned Chrome executable",
	);
const port = Number(process.env.RIMECUT_WEB_DRIVER_PORT ?? "9517");
if (!Number.isInteger(port) || port < 1 || port > 65535)
	throw new Error("invalid RIMECUT_WEB_DRIVER_PORT");

export const config: WebdriverIO.Config = {
	...shared,
	hostname: "127.0.0.1",
	port,
	path: "/",
	baseUrl: process.env.BASE_URL ?? "http://127.0.0.1:3191",
	specs: process.env.RIMECUT_E2E_SPECS?.split(",").map((spec) =>
		spec.trim(),
	) ?? [
		"./web-specs/export-content.test.ts",
		"./windows-specs/gauges-preview.test.ts",
		"./windows-specs/panorama-sphere.test.ts",
		"./windows-specs/panorama-project-migration.test.ts",
		"./web-specs/text-font-picker.test.ts",
		"./web-specs/agent-history.test.ts",
	],
	exclude: [],
	capabilities: [
		{
			browserName: "chrome",
			browserVersion,
			"goog:chromeOptions": {
				binary,
				args: [
					...(process.env.RIMECUT_E2E_SOFTWARE_GPU === "1"
						? [
								"--headless=new",
								"--enable-unsafe-webgpu",
								"--use-angle=swiftshader",
								"--enable-features=Vulkan",
								"--use-vulkan=swiftshader",
							]
						: []),
					"--window-size=1600,1000",
					"--no-first-run",
					"--no-default-browser-check",
				],
				prefs: {
					"download.default_directory": resolve(
						process.env.RIMECUT_E2E_RESULTS ?? "../../e2e-results/web",
						"downloads",
					),
					"download.prompt_for_download": false,
				},
			},
		},
	],
	beforeSession: (_config, capabilities) => {
		const options =
			"goog:chromeOptions" in capabilities
				? capabilities["goog:chromeOptions"]
				: undefined;
		if (options && "args" in options)
			options.args = [...(options.args ?? []), ...ciChromeProfileArgs()];
	},
	before: async () => {
		if (browser.capabilities.browserVersion !== browserVersion)
			throw new Error(
				`expected pinned Chrome ${browserVersion}, received ${browser.capabilities.browserVersion}`,
			);
		// The production editor reads the E2E marker when its singleton is created.
		await browser.scriptAddPreloadScript({
			functionDeclaration: "() => { globalThis.__RIMECUT_E2E__ = true; }",
		});
		await browser.url("/projects");
		const capabilities = await browser.executeAsync(
			(
				done: (value: {
					webgpu: boolean;
					webcodecs: boolean;
					encoders?: Record<string, boolean | string>;
					renderer: string | null;
				}) => void,
			) => {
				void (async () => {
					const navigatorWithGpu = navigator as Navigator & {
						gpu?: { requestAdapter(): Promise<unknown> };
					};
					const gpu = navigatorWithGpu.gpu;
					const adapter = await gpu?.requestAdapter();
					const context = document.createElement("canvas").getContext("webgl2");
					const renderer = context?.getParameter(context.RENDERER) ?? null;
					context?.getExtension("WEBGL_lose_context")?.loseContext();
					const encoders: Record<string, boolean | string> = {};
					if (typeof VideoEncoder !== "undefined") {
						for (const hardwareAcceleration of [
							"prefer-hardware",
							"prefer-software",
							"no-preference",
						] as const) {
							try {
								encoders[hardwareAcceleration] =
									(
										await VideoEncoder.isConfigSupported({
											codec: "avc1.640032",
											width: 1920,
											height: 1080,
											bitrate: 20_200_000,
											hardwareAcceleration,
										})
									).supported === true;
							} catch (error) {
								encoders[hardwareAcceleration] = String(error);
							}
						}
					}
					done({
						encoders,
						webgpu: Boolean(adapter),
						webcodecs:
							typeof VideoDecoder !== "undefined" &&
							typeof VideoEncoder !== "undefined",
						renderer,
					});
				})().catch(() =>
					done({ webgpu: false, webcodecs: false, renderer: null }),
				);
			},
		);
		writeFileSync(
			resolve(
				process.env.RIMECUT_E2E_RESULTS ?? "../../e2e-results/web",
				"preflight.json",
			),
			`${JSON.stringify({ browserVersion: browser.capabilities.browserVersion, ...capabilities }, null, 2)}\n`,
		);
		if (!capabilities.webgpu || !capabilities.webcodecs)
			throw new Error(
				`required public Web capabilities unavailable: ${JSON.stringify(capabilities)}`,
			);
	},
};
