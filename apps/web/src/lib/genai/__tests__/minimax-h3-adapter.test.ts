import { afterEach, describe, expect, it, mock, spyOn } from "bun:test";
import {
	MiniMaxH3ValidationError,
	minimaxH3Adapter,
} from "../video/minimax-h3-adapter";
import type { VideoCredentials, VideoGenerationRequest } from "../video/types";

const credentials: VideoCredentials = {
	apiKey: "minimax-key",
	baseUrl: "https://api.minimax.io",
	model: "MiniMax-H3",
};

function makeRequest(
	patch: Partial<VideoGenerationRequest> = {},
): VideoGenerationRequest {
	return {
		prompt: "A skateboarder crosses a neon plaza",
		durationSeconds: 5,
		aspectRatio: "16:9",
		resolution: "2K",
		references: [],
		...patch,
	};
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

describe("minimaxH3Adapter", () => {
	it("builds and sends text-to-video payload", async () => {
		let envelope: Record<string, unknown> | undefined;
		mockFetch(async (_input, init) => {
			envelope = JSON.parse(String(init?.body));
			return Response.json({ task_id: "mm-1" });
		});

		await expect(
			minimaxH3Adapter.create(credentials, makeRequest()),
		).resolves.toEqual({ taskId: "mm-1" });
		expect(envelope).toEqual({
			route: "minimax-create",
			baseUrl: "https://api.minimax.io",
			apiKey: "minimax-key",
			payload: {
				model: "MiniMax-H3",
				content: [
					{ type: "text", text: "A skateboarder crosses a neon plaza" },
				],
				duration: 5,
				resolution: "2K",
				ratio: "16:9",
			},
		});
	});

	it("uses adaptive ratio for first-frame generation", async () => {
		let envelope: { payload?: { ratio?: string; content?: unknown[] } } = {};
		mockFetch(async (_input, init) => {
			envelope = JSON.parse(String(init?.body));
			return Response.json({ task_id: "mm-i2v" });
		});

		await minimaxH3Adapter.create(
			credentials,
			makeRequest({
				references: [
					{
						mediaAssetId: "image-1",
						kind: "image",
						role: "first_frame",
						dataUrl: "data:image/png;base64,AA==",
					},
				],
			}),
		);

		expect(envelope.payload?.ratio).toBe("adaptive");
		expect(envelope.payload?.content).toContainEqual({
			type: "image_url",
			image_url: { url: "data:image/png;base64,AA==" },
			role: "first_frame",
		});
	});

	it("maps generic reference roles by media kind", async () => {
		let content: unknown[] = [];
		mockFetch(async (_input, init) => {
			const envelope = JSON.parse(String(init?.body)) as {
				payload: { content: unknown[] };
			};
			content = envelope.payload.content;
			return Response.json({ task_id: "mm-ref" });
		});

		await minimaxH3Adapter.create(
			credentials,
			makeRequest({
				references: [
					{
						mediaAssetId: "image-1",
						kind: "image",
						role: "reference",
						dataUrl: "data:image/png;base64,AA==",
					},
					{
						mediaAssetId: "video-1",
						kind: "video",
						role: "reference",
						dataUrl: "data:video/mp4;base64,AA==",
					},
					{
						mediaAssetId: "audio-1",
						kind: "audio",
						role: "reference",
						dataUrl: "data:audio/mp3;base64,AA==",
					},
				],
			}),
		);

		expect(content).toContainEqual({
			type: "image_url",
			image_url: { url: "data:image/png;base64,AA==" },
			role: "reference_image",
		});
		expect(content).toContainEqual({
			type: "video_url",
			video_url: { url: "data:video/mp4;base64,AA==" },
			role: "reference_video",
		});
		expect(content).toContainEqual({
			type: "audio_url",
			audio_url: { url: "data:audio/mp3;base64,AA==" },
			role: "reference_audio",
		});
	});

	it("rejects incompatible first-frame and reference modes before fetch", async () => {
		const fetchMock = mockFetch(async () =>
			Response.json({ task_id: "unexpected" }),
		);
		await expect(
			minimaxH3Adapter.create(
				credentials,
				makeRequest({
					references: [
						{
							mediaAssetId: "first",
							kind: "image",
							role: "first_frame",
							dataUrl: "data:image/png;base64,AA==",
						},
						{
							mediaAssetId: "ref",
							kind: "image",
							role: "reference",
							dataUrl: "data:image/png;base64,AA==",
						},
					],
				}),
			),
		).rejects.toBeInstanceOf(MiniMaxH3ValidationError);
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it("rejects unsupported prompt, duration, resolution, and ratio", async () => {
		for (const invalid of [
			makeRequest({ prompt: "x".repeat(7001) }),
			makeRequest({ durationSeconds: 3 }),
			makeRequest({ resolution: "1080p" }),
			makeRequest({ aspectRatio: "2.35:1" }),
		]) {
			await expect(
				minimaxH3Adapter.create(credentials, invalid),
			).rejects.toBeInstanceOf(MiniMaxH3ValidationError);
		}
	});

	it("normalizes query results", async () => {
		mockFetch(async () =>
			Response.json({
				task: {
					id: "mm-1",
					status: "succeeded",
					content: { url: "https://cdn.example/mm.mp4" },
				},
			}),
		);

		await expect(minimaxH3Adapter.get(credentials, "mm-1")).resolves.toEqual({
			taskId: "mm-1",
			status: "succeeded",
			outputUrl: "https://cdn.example/mm.mp4",
		});
	});

	it("does not claim a running task was cancelled", async () => {
		mockFetch(async () =>
			Response.json(
				{
					type: "error",
					error: {
						type: "bad_request_error",
						message: "running task cannot be cancelled (2013)",
						http_code: "400",
					},
				},
				{ status: 400 },
			),
		);

		await expect(minimaxH3Adapter.cancel(credentials, "mm-1")).resolves.toBe(
			"not-cancellable",
		);
	});
});
