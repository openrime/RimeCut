import { afterEach, describe, expect, it, mock, spyOn } from "bun:test";
import { POST } from "../route";

function makeRequest(body: Record<string, unknown>): Request {
	return new Request("http://localhost/api/genai/proxy", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(body),
	});
}

function mockFetch(
	implementation: (
		...args: Parameters<typeof fetch>
	) => ReturnType<typeof fetch>,
) {
	return spyOn(globalThis, "fetch").mockImplementation(
		Object.assign(implementation, { preconnect: globalThis.fetch.preconnect }),
	);
}

afterEach(() => {
	mock.restore();
});

describe("GenAI MiniMax proxy routes", () => {
	it("maps create to the fixed MiniMax V2 path", async () => {
		let upstreamUrl = "";
		let upstreamInit: RequestInit | undefined;
		mockFetch(async (input, init) => {
			upstreamUrl = String(input);
			upstreamInit = init;
			return Response.json({ task_id: "mm-1" });
		});

		const response = await POST(
			makeRequest({
				route: "minimax-create",
				baseUrl: "https://api.minimax.io/",
				apiKey: "mm-key",
				payload: { model: "MiniMax-H3", content: [] },
				path: "https://attacker.invalid/steal",
			}),
		);

		expect(response.status).toBe(200);
		expect(upstreamUrl).toBe("https://api.minimax.io/v2/video_generation");
		expect(upstreamInit?.method).toBe("POST");
		expect(upstreamInit?.headers).toEqual({
			"Content-Type": "application/json",
			Authorization: "Bearer mm-key",
		});
		expect(JSON.parse(String(upstreamInit?.body))).toEqual({
			model: "MiniMax-H3",
			content: [],
		});
	});

	it("maps query and cancel to fixed encoded task paths", async () => {
		const calls: Array<{ url: string; method?: string }> = [];
		mockFetch(async (input, init) => {
			calls.push({ url: String(input), method: init?.method });
			return Response.json({ task: { id: "id/1", status: "queued" } });
		});

		for (const route of ["minimax-get", "minimax-cancel"] as const) {
			const response = await POST(
				makeRequest({
					route,
					baseUrl: "https://api.minimax.io",
					apiKey: "mm-key",
					taskId: "id/1",
				}),
			);
			expect(response.status).toBe(200);
		}

		expect(calls).toEqual([
			{
				url: "https://api.minimax.io/v2/query/video_generation/id%2F1",
				method: "GET",
			},
			{
				url: "https://api.minimax.io/v2/video_generation/id%2F1",
				method: "DELETE",
			},
		]);
	});

	it("rejects a MiniMax task route without taskId", async () => {
		mockFetch(async () => Response.json({ unexpected: true }));
		const response = await POST(
			makeRequest({
				route: "minimax-get",
				baseUrl: "https://api.minimax.io",
				apiKey: "mm-key",
			}),
		);
		expect(response.status).toBe(400);
		expect(global.fetch).not.toHaveBeenCalled();
	});
});
