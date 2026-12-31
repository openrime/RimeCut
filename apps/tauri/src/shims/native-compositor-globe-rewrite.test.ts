import { afterEach, expect, test } from "bun:test";
import type {
	FrameDescriptor,
	TextureUploadDescriptor,
} from "@/services/renderer/compositor/types";
import { NativeCompositor } from "./native-compositor";

const cleanups: Array<() => void> = [];

afterEach(() => {
	for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

/**
 * Captures the frame each `gpu_*` command receives, so a test can assert on
 * what actually crosses to the Rust host rather than on internal state.
 */
async function createHarness() {
	const canvas = {
		width: 0,
		height: 0,
		getContext: (kind: string) =>
			kind === "2d"
				? {
						createImageData: (width: number, height: number) => ({
							data: new Uint8ClampedArray(width * height * 4),
						}),
						putImageData: () => {},
					}
				: null,
	};
	const originalDocument = Object.getOwnPropertyDescriptor(
		globalThis,
		"document",
	);
	Object.defineProperty(globalThis, "document", {
		configurable: true,
		value: { createElement: () => canvas },
	});
	cleanups.push(() => {
		if (originalDocument)
			Object.defineProperty(globalThis, "document", originalDocument);
		else Reflect.deleteProperty(globalThis, "document");
	});

	const sent: Array<{ command: string; payload: unknown }> = [];
	const compositor = new NativeCompositor({
		hasPendingNativeFrames: () => false,
		invokeCommand: async <T>(
			command: string,
			payload?: unknown,
		): Promise<T> => {
			sent.push({ command, payload });
			const result: unknown =
				command === "gpu_render_frame"
					? new Uint8Array([0, 0, 0, 255]).buffer
					: true;
			return result as T;
		},
	});
	await compositor.ensureInitialized({ width: 1, height: 1 });
	return { compositor, sent };
}

/**
 * Extracts the frame the host received, validating the shape once here so the
 * assertions below read fully typed values.
 */
function renderedFrame(
	sent: Array<{ command: string; payload: unknown }>,
): FrameDescriptor {
	const entry = sent.find((item) => item.command === "gpu_render_frame");
	if (!entry) throw new Error("gpu_render_frame was never invoked");
	const payload = entry.payload;
	if (!payload || typeof payload !== "object" || !("frame" in payload)) {
		throw new Error("gpu_render_frame payload carries no frame");
	}
	// The host contract fixes this shape; validated above.
	return payload.frame as FrameDescriptor;
}
function layer(textureId: string) {
	return {
		type: "layer" as const,
		textureId,
		opacity: 1,
		blendMode: "normal" as const,
		transform: {
			centerX: 0.5,
			centerY: 0.5,
			width: 1,
			height: 1,
			rotationDegrees: 0,
			flipX: false,
			flipY: false,
		},
		effectPassGroups: [],
	};
}

/**
 * The host resolves a globe's nested source against the same texture store as
 * a top-level layer (`compositor.rs` `render_globe_source_erp`) and searches it
 * for frame backends (`layer_backend`). If `rewriteTextureIds` skips the nested
 * layer, the host receives a pre-decode id it cannot resolve and the globe
 * gauge fails with MissingTexture whenever native decode is active.
 */
test("rewrites native texture ids inside a globe source", async () => {
	const harness = await createHarness();
	const frame: FrameDescriptor = {
		width: 1,
		height: 1,
		clear: { color: [0, 0, 0, 1] },
		time: 0,
		items: [
			{
				...layer("gauge-backdrop"),
				globe: {
					source: layer("front"),
					sourceKey: "front-globe",
					observerQuaternion: [1, 0, 0, 0],
					viewRotation: [1, 0, 0, 0, 1, 0, 0, 0, 1],
				},
			},
		],
	} as unknown as FrameDescriptor;
	const textures: TextureUploadDescriptor[] = [
		{
			kind: "native-texture",
			id: "front",
			textureId: "video:front@1:frame",
			width: 1,
			height: 1,
		},
	];

	await harness.compositor.render(frame, textures);

	const sentFrame = renderedFrame(harness.sent);
	const first = sentFrame.items[0];
	if (!first || !("globe" in first) || !first.globe) {
		throw new Error("rendered frame lost its globe layer");
	}
	expect(first.globe.source.textureId).toBe("video:front@1:frame");
});

/** A layer without a globe must keep its existing rewrite behaviour. */
test("rewrites native texture ids on a top-level layer", async () => {
	const harness = await createHarness();
	const frame: FrameDescriptor = {
		width: 1,
		height: 1,
		clear: { color: [0, 0, 0, 1] },
		time: 0,
		items: [layer("front")],
	} as unknown as FrameDescriptor;
	const textures: TextureUploadDescriptor[] = [
		{
			kind: "native-texture",
			id: "front",
			textureId: "video:front@1:frame",
			width: 1,
			height: 1,
		},
	];

	await harness.compositor.render(frame, textures);

	const first = renderedFrame(harness.sent).items[0];
	if (!first || !("textureId" in first)) {
		throw new Error("rendered frame lost its layer");
	}
	expect(first.textureId).toBe("video:front@1:frame");
});

/** Rewriting must follow the canonical `masks[]` contract on layers and scene effects. */
test("rewrites native texture ids across layer masks[] and sceneEffect masks[]", async () => {
	const harness = await createHarness();
	const frame: FrameDescriptor = {
		width: 1,
		height: 1,
		clear: { color: [0, 0, 0, 1] },
		time: 0,
		items: [
			{
				...layer("front"),
				masks: [{ textureId: "layer-mask", feather: 0, inverted: false }],
			},
			{
				type: "sceneEffect",
				masks: [{ textureId: "scene-mask", feather: 2, inverted: true }],
				effectPassGroups: [
					[{ shader: "fx", uniforms: {}, auxTextureId: "front" }],
				],
			},
		],
	};
	const textures: TextureUploadDescriptor[] = [
		{
			kind: "native-texture",
			id: "front",
			textureId: "video:front@2:frame",
			width: 1,
			height: 1,
		},
		{
			kind: "native-texture",
			id: "layer-mask",
			textureId: "video:layer-mask@2:frame",
			width: 1,
			height: 1,
		},
		{
			kind: "native-texture",
			id: "scene-mask",
			textureId: "video:scene-mask@2:frame",
			width: 1,
			height: 1,
		},
	];

	await harness.compositor.render(frame, textures);

	const sent = renderedFrame(harness.sent);
	const first = sent.items[0];
	const second = sent.items[1];
	if (first?.type !== "layer" || second?.type !== "sceneEffect") {
		throw new Error("rendered frame lost layer or sceneEffect items");
	}
	expect(first.textureId).toBe("video:front@2:frame");
	expect(first.masks?.[0]?.textureId).toBe("video:layer-mask@2:frame");
	expect(second.masks?.[0]?.textureId).toBe("video:scene-mask@2:frame");
	expect(second.effectPassGroups[0]?.[0]?.auxTextureId).toBe(
		"video:front@2:frame",
	);
});
