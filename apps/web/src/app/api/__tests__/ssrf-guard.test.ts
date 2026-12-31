import { afterEach, describe, expect, test } from "bun:test";
import {
	AI_CHAT_ALLOWED_HOSTS,
	SEEDANCE_ALLOWED_HOSTS,
	isPrivateOrReservedIp,
	resetFallbackRateLimitForTests,
	validateUpstreamUrl,
} from "../_lib/upstream-url";
import { POST as aiChatPost } from "../ai/chat/route";
import { POST as genaiProxyPost } from "../genai/proxy/route";

const originalFetch = globalThis.fetch;

afterEach(() => {
	globalThis.fetch = originalFetch;
	resetFallbackRateLimitForTests();
	delete process.env.RIMECUT_ALLOWED_UPSTREAM_HOSTS;
});

function jsonPost(url: string, body: unknown, ip = "198.51.100.10"): Request {
	return new Request(url, {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			"x-forwarded-for": ip,
		},
		body: JSON.stringify(body),
	});
}

describe("upstream URL SSRF guard", () => {
	test("blocks private, loopback, link-local, metadata, and IPv4-mapped IPv6 literals", () => {
		for (const ip of [
			"0.0.0.0",
			"10.0.0.1",
			"100.64.0.1",
			"127.0.0.1",
			"169.254.169.254",
			"172.16.0.1",
			"172.31.255.254",
			"192.168.1.1",
			"224.0.0.1",
			"::",
			"::1",
			"::ffff:127.0.0.1",
			"::ffff:169.254.169.254",
			"::ffff:7f00:1",
			"fc00::1",
			"fd12:3456::1",
			"fe80::1",
			"64:ff9b::169.254.169.254",
		]) {
			expect(isPrivateOrReservedIp(ip)).toBe(true);
		}
		expect(isPrivateOrReservedIp("8.8.8.8")).toBe(false);
		expect(isPrivateOrReservedIp("1.1.1.1")).toBe(false);
	});

	test("rejects non-https, IP literals, metadata hosts, query/fragment smuggling, and DNS rebinding", async () => {
		const publicLookup = async () => ["93.184.216.34"];

		const httpRes = await validateUpstreamUrl("http://api.openai.com/v1", {
			allowlist: AI_CHAT_ALLOWED_HOSTS,
			isBaseUrl: true,
			lookupAddresses: publicLookup,
		});
		expect(httpRes.ok).toBe(false);
		if (!httpRes.ok) expect(httpRes.status).toBe(400);

		const smuggleQuery = await validateUpstreamUrl(
			"https://api.openai.com/v1?redirect=evil",
			{
				allowlist: AI_CHAT_ALLOWED_HOSTS,
				isBaseUrl: true,
				lookupAddresses: publicLookup,
			},
		);
		expect(smuggleQuery.ok).toBe(false);
		if (!smuggleQuery.ok) expect(smuggleQuery.status).toBe(400);

		const smuggleHash = await validateUpstreamUrl(
			"https://api.openai.com/v1#ignored",
			{
				allowlist: AI_CHAT_ALLOWED_HOSTS,
				isBaseUrl: true,
				lookupAddresses: publicLookup,
			},
		);
		expect(smuggleHash.ok).toBe(false);
		if (!smuggleHash.ok) expect(smuggleHash.status).toBe(400);

		const dnsRebind = await validateUpstreamUrl("https://api.openai.com/v1", {
			allowlist: AI_CHAT_ALLOWED_HOSTS,
			isBaseUrl: true,
			lookupAddresses: async () => ["169.254.169.254"],
		});
		expect(dnsRebind.ok).toBe(false);
		if (!dnsRebind.ok) expect(dnsRebind.status).toBe(403);

		const valid = await validateUpstreamUrl(
			"https://ark.cn-beijing.volces.com/api/v3",
			{
				allowlist: SEEDANCE_ALLOWED_HOSTS,
				isBaseUrl: true,
				lookupAddresses: publicLookup,
			},
		);
		expect(valid.ok).toBe(true);
	});
});

describe("/api/ai/chat SSRF protection", () => {
	const blockedUrls = [
		"http://127.0.0.1:8080/v1",
		"http://169.254.169.254/latest/meta-data",
		"https://169.254.169.254/latest/meta-data",
		"https://10.0.0.5/v1",
		"https://192.168.1.10/v1",
		"https://[::1]/v1",
		"https://metadata.google.internal/computeMetadata/v1",
		"https://evil.example.com/v1",
		"https://api.openai.com:8443/v1",
		"https://api.openai.com/v1?x=1",
	];

	for (const baseUrl of blockedUrls) {
		test(`rejects ${baseUrl} without calling upstream fetch`, async () => {
			let fetchCalled = false;
			globalThis.fetch = (async () => {
				fetchCalled = true;
				return new Response("unexpected", { status: 200 });
			}) as unknown as typeof fetch;

			const response = await aiChatPost(
				jsonPost("http://localhost/api/ai/chat", {
					baseUrl,
					apiKey: "sk-test",
					model: "gpt-4.1",
					messages: [{ role: "user", content: "hello" }],
				}),
			);
			expect(fetchCalled).toBe(false);
			expect([400, 403]).toContain(response.status);
		});
	}
});

describe("/api/genai/proxy SSRF protection across all routes", () => {
	const jsonRoutes = [
		{
			route: "seedance-create",
			extra: { model: "m", content: [] },
		},
		{
			route: "seedance-get",
			extra: { taskId: "task-1" },
		},
		{
			route: "seedance-cancel",
			extra: { taskId: "task-1" },
		},
		{
			route: "minimax-create",
			extra: { payload: { prompt: "a" } },
		},
		{
			route: "minimax-get",
			extra: { taskId: "task-1" },
		},
		{
			route: "minimax-cancel",
			extra: { taskId: "task-1" },
		},
		{
			route: "openai-images",
			extra: { model: "gpt-image-1", prompt: "cat" },
		},
	] as const;

	const maliciousBases = [
		"http://127.0.0.1:9000",
		"https://169.254.169.254",
		"https://10.10.10.10",
		"https://attacker.invalid",
	];

	for (const { route, extra } of jsonRoutes) {
		test(`rejects SSRF targets on ${route} without calling fetch`, async () => {
			let fetchCalled = false;
			globalThis.fetch = (async () => {
				fetchCalled = true;
				return new Response("unexpected", { status: 200 });
			}) as unknown as typeof fetch;

			for (const baseUrl of maliciousBases) {
				const response = await genaiProxyPost(
					jsonPost("http://localhost/api/genai/proxy", {
						route,
						baseUrl,
						apiKey: "key-test",
						...extra,
					}),
				);
				expect(fetchCalled).toBe(false);
				expect([400, 403]).toContain(response.status);
			}
		});
	}

	test("rejects cross-provider host confusion on seedance and minimax routes", async () => {
		let fetchCalled = false;
		globalThis.fetch = (async () => {
			fetchCalled = true;
			return new Response("unexpected", { status: 200 });
		}) as unknown as typeof fetch;

		const res = await genaiProxyPost(
			jsonPost("http://localhost/api/genai/proxy", {
				route: "seedance-get",
				baseUrl: "https://api.openai.com/v1",
				apiKey: "key-test",
				taskId: "t1",
			}),
		);
		expect(fetchCalled).toBe(false);
		expect(res.status).toBe(403);
	});
});
