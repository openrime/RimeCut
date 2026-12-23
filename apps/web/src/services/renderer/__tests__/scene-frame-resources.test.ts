import { afterAll, expect, mock, spyOn, test } from "bun:test";

/**
 * Regression for Web prepared-frame ownership (issue #16 P3).
 *
 * A prepared frame owns immutable snapshots of every nested (`template-clip`)
 * composite it returns. Preparing a later frame must not mutate or close an
 * earlier frame, and `release()` must be idempotent, run exactly once per
 * owned snapshot, and still run when preparation fails part-way.
 */

const originalImageBitmap = (globalThis as { ImageBitmap?: unknown })
	.ImageBitmap;

class FakeImageBitmap {
	closed = 0;
	constructor(
		readonly width: number,
		readonly height: number,
	) {}
	close(): void {
		this.closed++;
	}
}
(globalThis as { ImageBitmap?: unknown }).ImageBitmap = FakeImageBitmap;

afterAll(() => {
	if (originalImageBitmap === undefined) {
		delete (globalThis as { ImageBitmap?: unknown }).ImageBitmap;
	} else {
		(globalThis as { ImageBitmap?: unknown }).ImageBitmap = originalImageBitmap;
	}
});

const canvases: FakeCanvas[] = [];

// The fake canvas is installed as the global OffscreenCanvas instead of
// mocking `../canvas-utils`: `mock.module()` is process-global, Bun cannot
// undo it, and a leaked stub factory breaks later files that rasterize with
// the real helper (e.g. gauge-node's headless fallback test).
const originalOffscreenCanvas: typeof OffscreenCanvas | undefined =
	globalThis.OffscreenCanvas;

class FakeCanvas {
	private currentWidth: number;
	private currentHeight: number;
	private context: CanvasRenderingContext2D | undefined;
	/** Pixels drawn into this canvas (any paint operation). */
	paint = 0;
	/** Number of times a release-style zero dimension write happened. */
	zeroAssignments = 0;

	constructor(width: number, height: number) {
		this.currentWidth = width;
		this.currentHeight = height;
		canvases.push(this);
	}

	get width(): number {
		return this.currentWidth;
	}
	set width(value: number) {
		if (value === 0) this.zeroAssignments++;
		this.currentWidth = value;
	}
	get height(): number {
		return this.currentHeight;
	}
	set height(value: number) {
		if (value === 0) this.zeroAssignments++;
		this.currentHeight = value;
	}

	getContext(_kind: "2d"): CanvasRenderingContext2D {
		if (!this.context) {
			const target: Record<string | symbol, unknown> = {
				canvas: this,
				drawImage: () => {
					this.paint++;
				},
				clearRect: () => {
					this.paint++;
				},
				fillRect: () => {
					this.paint++;
				},
			};
			this.context = new Proxy(target, {
				get: (values, property) =>
					property in values ? values[property] : () => undefined,
				set: (values, property, value) => {
					values[property] = value;
					return true;
				},
			}) as unknown as CanvasRenderingContext2D;
		}
		return this.context;
	}
}

// `canvas-utils` resolves its canvas from the global constructor, so the
// fake is installed here and restored after this file: module mocks are
// process-global and Bun cannot undo them.
Object.defineProperty(globalThis, "OffscreenCanvas", {
	configurable: true,
	writable: true,
	value: FakeCanvas,
});

afterAll(() => {
	if (originalOffscreenCanvas === undefined) {
		Reflect.deleteProperty(globalThis, "OffscreenCanvas");
		return;
	}
	Object.defineProperty(globalThis, "OffscreenCanvas", {
		configurable: true,
		writable: true,
		value: originalOffscreenCanvas,
	});
});

mock.module("../canvas2d-preview-compositor", () => ({
	Canvas2dPreviewCompositor: class {
		render({
			context,
			frame,
		}: {
			context: CanvasRenderingContext2D;
			frame: { width: number; height: number; items: unknown[] };
		}) {
			context.fillRect(0, 0, frame.width, frame.height);
			return { drew: frame.items.length > 0, diagnostics: [] };
		}
		dispose(): void {}
	},
}));

// Dynamic import is required here: the canvas/compositor stubs above must be
// installed before scene-frame-host captures its module bindings.
const { HostSceneResources, prepareHostSceneFrame } = await import(
	"../scene-frame-host"
);
const { compositorHost } = await import("../compositor/compositor-host");
const { TICKS_PER_SECOND } = await import("@/lib/wasm");

function templateElement(id: string) {
	return {
		id,
		name: id,
		type: "template-clip",
		templateId: `template-${id}`,
		templateScene: {
			id: `template-${id}`,
			name: id,
			tracks: {
				main: { id: "main", type: "video", elements: [] },
				overlay: [],
				audio: [],
			},
		},
		templateMeta: {
			name: id,
			thumbnail: "",
			editableTexts: [],
			replaceableMedia: [],
		},
		textOverrides: {},
		mediaOverrides: {},
		startTime: 0,
		duration: 10 * TICKS_PER_SECOND,
		trimStart: 0,
		trimEnd: 0,
		params: {},
	};
}

/** Every template-clip occurrence reaches the nested-scene materializer. */
function templateRequest({
	elementIds = ["nested-a"],
	time = 0,
}: {
	elementIds?: string[];
	time?: number;
} = {}) {
	return {
		payload: {
			id: "scene-1",
			tracks: {
				main: {
					id: "main",
					type: "video",
					elements: elementIds.map(templateElement),
				},
				overlay: [],
				audio: [],
			},
		},
		time,
		width: 320,
		height: 180,
		positionScale: 1,
		background: { type: "color", color: "#000000" },
	};
}

function externalTexture(frame: {
	textures: readonly { kind: string; source?: CanvasImageSource }[];
}) {
	const texture = frame.textures[0];
	if (!texture || texture.kind !== "external" || !texture.source) {
		throw new Error("expected one external nested-scene texture");
	}
	return texture.source;
}

test("GPU nested bitmaps survive later preparation and release exactly once", async () => {
	const bitmaps: FakeImageBitmap[] = [];
	const composite = spyOn(
		compositorHost,
		"renderIndependentBitmap",
	).mockImplementation(async (_frame, _textures, options) => {
		const bitmap = new FakeImageBitmap(options.width, options.height);
		bitmaps.push(bitmap);
		return bitmap as unknown as ImageBitmap;
	});
	const resources = new HostSceneResources();
	try {
		const a = await prepareHostSceneFrame(templateRequest(), [], { resources });
		const aBitmap = externalTexture(a) as unknown as FakeImageBitmap;
		const b = await prepareHostSceneFrame(
			templateRequest({ time: TICKS_PER_SECOND }),
			[],
			{ resources },
		);
		const bBitmap = externalTexture(b) as unknown as FakeImageBitmap;

		expect(bitmaps).toEqual([aBitmap, bBitmap]);
		// Preparing B must not close or mutate A's owned bitmap.
		expect(aBitmap.closed).toBe(0);
		expect(aBitmap.width).toBe(320);
		expect(bBitmap.closed).toBe(0);

		a.release();
		a.release();
		expect(aBitmap.closed).toBe(1);
		expect(bBitmap.closed).toBe(0);

		b.release();
		b.release();
		expect(bBitmap.closed).toBe(1);
	} finally {
		resources.dispose();
		composite.mockRestore();
		expect(bitmaps.every((bitmap) => bitmap.closed === 1)).toBe(true);
	}
});

test("Canvas2D nested snapshots are immutable copies, not the reused surface", async () => {
	const resources = new HostSceneResources();
	try {
		const a = await prepareHostSceneFrame(templateRequest(), [], {
			resources,
			canvas2d: true,
		});
		const aSnapshot = externalTexture(a) as unknown as FakeCanvas;
		expect(aSnapshot).toBeInstanceOf(FakeCanvas);
		const aPaint = aSnapshot.paint;

		const b = await prepareHostSceneFrame(
			templateRequest({ time: TICKS_PER_SECOND }),
			[],
			{ resources, canvas2d: true },
		);
		const bSnapshot = externalTexture(b) as unknown as FakeCanvas;

		expect(bSnapshot).toBeInstanceOf(FakeCanvas);
		expect(bSnapshot).not.toBe(aSnapshot);
		// Repainting the occurrence's shared Canvas2D surface for B must not
		// change the pixels returned to A.
		expect(aSnapshot.paint).toBe(aPaint);
		expect(aSnapshot.width).toBe(320);

		a.release();
		a.release();
		expect(aSnapshot.zeroAssignments).toBe(2);
		expect(bSnapshot.zeroAssignments).toBe(0);

		b.release();
		b.release();
		expect(bSnapshot.zeroAssignments).toBe(2);
	} finally {
		resources.dispose();
	}
});

test("failed preparation releases every snapshot already adopted by the frame", async () => {
	let composites = 0;
	const created: FakeImageBitmap[] = [];
	const composite = spyOn(
		compositorHost,
		"renderIndependentBitmap",
	).mockImplementation(async (_frame, _textures, options) => {
		composites++;
		if (composites === 2) throw new Error("nested composite failed");
		const bitmap = new FakeImageBitmap(options.width, options.height);
		created.push(bitmap);
		return bitmap as unknown as ImageBitmap;
	});
	const resources = new HostSceneResources();
	try {
		await expect(
			prepareHostSceneFrame(
				templateRequest({ elementIds: ["nested-a", "nested-b"] }),
				[],
				{ resources },
			),
		).rejects.toThrow("nested composite failed");
		// The first composite resolves (and is adopted) before the second
		// rejects, so the scope has already drained it by the time the
		// preparation promise settles.
		expect(created).toHaveLength(1);
		expect(created[0]?.closed).toBe(1);

		resources.dispose();
		expect(created[0]?.closed).toBe(1);
	} finally {
		resources.dispose();
		composite.mockRestore();
	}
});

test("HostSceneResources.whenDisposed awaits async releaseProgramResources before settling", async () => {
	const gate: { resolve?: () => void } = {};
	const releasedNamespaces: string[] = [];
	const resources = new HostSceneResources({
		compositor: {
			nativeGpu: true,
			releaseProgramResources: (namespace: string) => {
				releasedNamespaces.push(namespace);
				return new Promise<void>((resolve) => {
					gate.resolve = resolve;
				});
			},
		},
	});
	resources.trackProgramNamespace("disflow/test-clip");

	let settled = false;
	resources.dispose();
	const disposed = resources.whenDisposed().then(() => {
		settled = true;
	});

	await Promise.resolve();
	await Promise.resolve();
	await Promise.resolve();
	expect(releasedNamespaces).toEqual([
		`${resources.namespace}disflow/test-clip`,
	]);
	expect(settled).toBe(false);

	gate.resolve?.();
	await disposed;
	expect(settled).toBe(true);
});
