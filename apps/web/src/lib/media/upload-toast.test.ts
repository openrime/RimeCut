import { expect, test } from "bun:test";
import { showMediaUploadToast } from "./upload-toast";

test("starts a media upload when the WebView suspends animation frames", async () => {
	const names = ["requestAnimationFrame", "cancelAnimationFrame"] as const;
	const descriptors = names.map((name) =>
		Object.getOwnPropertyDescriptor(globalThis, name),
	);
	const pendingFrames = new Set<number>();
	let nextFrameId = 0;
	Object.assign(globalThis, {
		requestAnimationFrame: () => {
			const id = ++nextFrameId;
			pendingFrames.add(id);
			return id;
		},
		cancelAnimationFrame: (id: number) => pendingFrames.delete(id),
	});
	try {
		let uploadCalls = 0;
		const result = await showMediaUploadToast({
			filesCount: 1,
			promise: async () => {
				uploadCalls += 1;
				return { uploadedCount: 1, assetNames: ["video.mp4"] };
			},
		});
		expect(result.uploadedCount).toBe(1);
		expect(uploadCalls).toBe(1);
		expect(pendingFrames.size).toBe(0);
	} finally {
		for (const [index, name] of names.entries()) {
			const descriptor = descriptors[index];
			if (descriptor) Object.defineProperty(globalThis, name, descriptor);
			else Reflect.deleteProperty(globalThis, name);
		}
	}
}, 1_000);
