import { afterEach, describe, expect, it, mock, spyOn } from "bun:test";
import { seedanceAdapter } from "../video/seedance-adapter";
import type { VideoCredentials, VideoGenerationRequest } from "../video/types";

const credentials: VideoCredentials = {
	apiKey: "ark-key",
	baseUrl: "https://ark.example/api/v3",
	model: "seedance-endpoint",
};

const request: VideoGenerationRequest = {
	prompt: "A slow dolly shot",
	durationSeconds: 5,
	aspectRatio: "16:9",
	resolution: "720p",
	references: [
		{
			mediaAssetId: "image-1",
			kind: "image",
			role: "first_frame",
			dataUrl: "data:image/png;base64,AA==",
		},
		{
			mediaAssetId: "video-1",
			kind: "video",
			role: "reference",
			dataUrl: "data:video/mp4;base64,AA==",
		},
	],
};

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

describe("seedanceAdapter", () => {
	it("normalizes create and maps references to Ark content", async () => {
		let envelope: Record<string, unknown> | undefined;
		mockFetch(async (_input, init) => {
			envelope = JSON.parse(String(init?.body));
			return Response.json({ id: "ark-1" });
		});

		await expect(seedanceAdapter.create(credentials, request)).resolves.toEqual(
			{
				taskId: "ark-1",
			},
		);
		expect(envelope).toMatchObject({
			route: "seedance-create",
			model: "seedance-endpoint",
			ratio: "16:9",
			duration: 5,
			resolution: "720p",
			content: [
				{ type: "text", text: "A slow dolly shot" },
				{
					type: "image_url",
					image_url: { url: "data:image/png;base64,AA==" },
					role: "first_frame",
				},
				{
					type: "video_url",
					video_url: { url: "data:video/mp4;base64,AA==" },
				},
			],
		});
	});

	it("normalizes task output and provider errors", async () => {
		const replies = [
			Response.json({
				id: "ark-1",
				status: "succeeded",
				content: { video_url: "https://cdn.example/video.mp4" },
			}),
			Response.json({
				id: "ark-2",
				status: "failed",
				error: { code: "BadInput", message: "invalid image" },
			}),
		];
		mockFetch(async () => {
			const response = replies.shift();
			if (!response) throw new Error("Unexpected extra Seedance request");
			return response;
		});
		await expect(seedanceAdapter.get(credentials, "ark-1")).resolves.toEqual({
			taskId: "ark-1",
			status: "succeeded",
			outputUrl: "https://cdn.example/video.mp4",
		});
		await expect(seedanceAdapter.get(credentials, "ark-2")).resolves.toEqual({
			taskId: "ark-2",
			status: "failed",
			error: { code: "BadInput", message: "invalid image" },
		});
	});

	it("normalizes successful cancellation", async () => {
		mockFetch(async () => new Response(null, { status: 204 }));
		await expect(seedanceAdapter.cancel(credentials, "ark-1")).resolves.toBe(
			"cancelled",
		);
	});
});
