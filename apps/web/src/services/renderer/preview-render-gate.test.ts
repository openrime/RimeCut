import { expect, test } from "bun:test";
import {
	PreviewRenderGate,
	canOverlapNativePreviewDelivery,
} from "./preview-render-gate";
import type {
	FrameDescriptor,
	LayerDescriptor,
	TextureUploadDescriptor,
} from "./compositor/types";

function deferred() {
	let resolve!: () => void;
	const promise = new Promise<void>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}

test("submitted delivery slots bound overlap while each preparation stays exclusive", () => {
	const gate = new PreviewRenderGate();
	const first = gate.begin(3);
	if (!first) throw new Error("first preparation missing");
	expect(gate.begin(3)).toBeNull();
	gate.handoff(first);
	const second = gate.begin(3);
	if (!second) throw new Error("second preparation missing");
	gate.handoff(second);
	const third = gate.begin(3);
	if (!third) throw new Error("third preparation missing");
	gate.handoff(third);
	expect(gate.begin(3)).toBeNull();
	gate.release(first);
	const fourth = gate.begin(3);
	expect(fourth).not.toBeNull();
	gate.release(first);
	expect(gate.begin(3)).toBeNull();
	gate.reset();
	expect(gate.begin()).not.toBeNull();
	gate.release(second);
	gate.release(third);
	expect(gate.begin()).toBeNull();
});

test("only an ordinary native source can overlap browser delivery", () => {
	const layer: LayerDescriptor = {
		type: "layer",
		textureId: "source",
		opacity: 1,
		blendMode: "normal",
		transform: {
			centerX: 1,
			centerY: 1,
			width: 2,
			height: 2,
			rotationDegrees: 0,
			flipX: false,
			flipY: false,
		},
		effectPassGroups: [],
		mask: null,
	};
	const frame: FrameDescriptor = {
		width: 2,
		height: 2,
		time: 0,
		clear: { color: [0, 0, 0, 1] },
		items: [layer],
	};
	const textures: TextureUploadDescriptor[] = [
		{
			kind: "native-texture",
			id: "source",
			textureId: "slot:0",
			sourceTimestampSeconds: 0,
			width: 2,
			height: 2,
		},
	];
	expect(canOverlapNativePreviewDelivery(frame, textures)).toBe(true);
	expect(canOverlapNativePreviewDelivery(frame, [])).toBe(false);
	expect(
		canOverlapNativePreviewDelivery(
			{ ...frame, items: [layer, layer] },
			textures,
		),
	).toBe(false);
	expect(
		canOverlapNativePreviewDelivery(
			{
				...frame,
				items: [
					{
						...layer,
						preTransformPasses: [{ shader: "blur", uniforms: { radius: 1 } }],
					},
				],
			},
			textures,
		),
	).toBe(false);
});

test("a surface reattachment invalidates the frame without stranding its gate", async () => {
	const gate = new PreviewRenderGate();
	const frame = gate.begin();
	if (!frame) throw new Error("expected the first render to start");
	const prepare = deferred();
	let presented = false;
	const render = (async () => {
		try {
			await prepare.promise;
			if (frame.generation === gate.generation) presented = true;
		} finally {
			gate.release(frame);
		}
	})();
	gate.invalidate();
	gate.invalidate();
	// Keep the same renderer serialized until its cancelled prepare has drained.
	expect(gate.begin()).toBeNull();
	prepare.resolve();
	await render;
	expect(presented).toBe(false);
	expect(gate.begin()).not.toBeNull();
});

test("a retired renderer's completion cannot release its replacement's frame", () => {
	const gate = new PreviewRenderGate();
	const oldFrame = gate.begin();
	if (!oldFrame) throw new Error("expected the old render to start");
	gate.reset();
	const newFrame = gate.begin();
	if (!newFrame) throw new Error("expected the replacement render to start");
	gate.release(oldFrame);
	expect(gate.begin()).toBeNull();
	gate.release(newFrame);
	expect(gate.begin()).not.toBeNull();
});

test("a repeated completion cannot release a later frame in the same generation", () => {
	const gate = new PreviewRenderGate();
	const first = gate.begin();
	if (!first) throw new Error("expected the first render to start");
	gate.release(first);
	const second = gate.begin();
	if (!second) throw new Error("expected the next render to start");
	expect(second.generation).toBe(first.generation);
	gate.release(first);
	expect(gate.begin()).toBeNull();
	gate.release(second);
	expect(gate.begin()).not.toBeNull();
});

test("failed preparation releases an invalidated frame before the next render", async () => {
	const gate = new PreviewRenderGate();
	const frame = gate.begin();
	if (!frame) throw new Error("expected a render to start");
	const prepare = deferred();
	const render = (async () => {
		try {
			await prepare.promise;
			throw new Error("prepare failed");
		} finally {
			gate.release(frame);
		}
	})();
	gate.invalidate();
	prepare.resolve();
	await expect(render).rejects.toThrow("prepare failed");
	expect(gate.begin()).not.toBeNull();
});
