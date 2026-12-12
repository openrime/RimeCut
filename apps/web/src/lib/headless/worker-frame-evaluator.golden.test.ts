import { afterEach, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";

/**
 * TS-side parity anchor for the shared golden FrameDescriptor fixture.
 *
 * The same `frame-descriptor.golden.json` is loaded by the Rust suite
 * (`rust/crates/rimecut-timeline/tests/frame_golden.rs`). Both sides
 * evaluate the same scene at the same tick: this suite exercises the Worker
 * adapter, shared Rust scene-frame owner and host texture materializers.
 * Layer transforms and bottom-to-top order must match the public fixture.
 */

import type { ProjectDocument } from "@rimecut/api/headless";
import type { MediaAsset } from "@/lib/media/types";
import { evaluateTestWorkerFrame as evaluateWorkerFrame } from "@/test-utils/scene-frame";
import { loadImageSource } from "@/services/renderer/nodes/image-node";
import { setRendererVideoCache } from "@/services/renderer/video-cache-resolver";

const FIXTURE = path.join(
	import.meta.dir,
	"..",
	"..",
	"..",
	"..",
	"..",
	"packages",
	"api",
	"__tests__",
	"fixtures",
	"frame-descriptor.golden.json",
);

interface ExpectedTransform {
	centerX: number;
	centerY: number;
	width: number;
	height: number;
	rotationDegrees: number;
	flipX: boolean;
	flipY: boolean;
}

interface ExpectedLayer {
	elementId: string;
	opacity: number;
	blendMode: string;
	transform: ExpectedTransform;
}

const golden = JSON.parse(readFileSync(FIXTURE, "utf8")) as {
	canvas: { width: number; height: number };
	positionScale: number;
	tick: number;
	renderSettings: { width: number; height: number; background: unknown };
	scene: unknown;
	mediaAssets: { id: string; width: number; height: number; url?: string }[];
	expectedLayers: ExpectedLayer[];
	expectedClear: { color: [number, number, number, number] };
	expectedTime: number;
};

afterEach(() => setRendererVideoCache(null));

/**
 * Media ids → decoded-frame dimensions, mirroring the Rust suite's
 * `media_dims`. Video frames are mocked at exactly these sizes so
 * contain-fit math consumes real source dimensions; image sources are
 * pre-loaded into the image cache (fetch + createImageBitmap are
 * stubbed — the same pattern as the LUT test) so `loadImageSourceSync`
 * resolves synchronously during evaluation.
 */
async function installMediaSources(): Promise<void> {
	const previousFetch = globalThis.fetch;
	const previousCreateImageBitmap = globalThis.createImageBitmap;
	const dims = new Map(
		golden.mediaAssets.map((m) => [m.id, { width: m.width, height: m.height }]),
	);
	globalThis.fetch = (() =>
		Promise.resolve(
			new Response(new Blob([new Uint8Array([1])])),
		)) as unknown as typeof fetch;
	globalThis.createImageBitmap = (async () => {
		// The mocked bitmap reports the first asset's size; per-URL sizes
		// are resolved below by pre-loading each image separately.
		throw new Error("replaced per-call");
	}) as typeof createImageBitmap;
	try {
		for (const asset of golden.mediaAssets) {
			if (!asset.url) continue;
			// The image cache keys by URL; stub a bitmap at the asset's size.
			const bitmap = {
				width: asset.width,
				height: asset.height,
				close: () => undefined,
			} as unknown as ImageBitmap;
			globalThis.createImageBitmap = (async () =>
				bitmap) as typeof createImageBitmap;
			await loadImageSource(asset.url);
		}
	} finally {
		globalThis.fetch = previousFetch;
		globalThis.createImageBitmap = previousCreateImageBitmap;
	}

	setRendererVideoCache({
		getExactFrameAt: async ({ mediaId }: { mediaId: string }) => {
			const size = dims.get(mediaId) ?? { width: 1280, height: 720 };
			return {
				kind: "external" as const,
				source: {} as CanvasImageSource,
				width: size.width,
				height: size.height,
				timestamp: 0,
			};
		},
		releaseSourceOwner: () => {},
		hasSecondaryTrack: () => false,
		getFrameAt: async ({ mediaId }: { mediaId: string }) => {
			const size = dims.get(mediaId) ?? { width: 1280, height: 720 };
			return {
				kind: "external" as const,
				source: {} as CanvasImageSource,
				width: size.width,
				height: size.height,
				timestamp: 0,
			};
		},
	});
}

function goldenMediaAssets(): MediaAsset[] {
	// Image elements require image assets; all other fixture media are videos.
	const imageMediaIds = new Set<string>();
	for (const track of Object.values(
		(golden.scene as { tracks: Record<string, unknown> }).tracks,
	)) {
		const elements = (
			track as { elements?: { type: string; mediaId?: string }[] }
		).elements;
		if (!elements) continue;
		for (const element of elements) {
			if (element.type === "image" && element.mediaId) {
				imageMediaIds.add(element.mediaId);
			}
		}
	}
	return golden.mediaAssets.map((entry) => ({
		id: entry.id,
		name: entry.id,
		type: (imageMediaIds.has(entry.id)
			? "image"
			: "video") as MediaAsset["type"],
		size: 1,
		lastModified: 0,
		width: entry.width,
		height: entry.height,
		duration: 10,
		fps: 30,
		source: { kind: "file" as const, file: new File([], entry.id) },
		url: entry.url ?? `blob:${entry.id}`,
	}));
}

function goldenDocument(): ProjectDocument {
	return {
		projectId: "golden-frame",
		schemaVersion: 2,
		revision: { counter: 1, hash: "0".repeat(64) },
		metadata: {
			title: "golden",
			createdAtMs: 0,
			updatedAtMs: 0,
			host: { platform: "test", appVersion: "0" },
		},
		timeline: {
			durationMicroseconds: 10_000_000,
			frameRateNumerator: 30,
			frameRateDenominator: 1,
			sampleRate: 48000,
			channels: 2,
		},
		renderSettings: golden.renderSettings as ProjectDocument["renderSettings"],
		providers: {},
		scenes: [
			{
				sceneId: "scene-1",
				ownerFeatureId: "rimecut.timeline",
				payloadSchemaVersion: 1,
				payloadHash: "0".repeat(64),
				payload: golden.scene as never,
			},
		],
		currentSceneId: "scene-1",
	};
}

test("golden scene evaluates to the pinned per-layer frame descriptor", async () => {
	await installMediaSources();
	const prepared = await evaluateWorkerFrame(
		goldenDocument(),
		{
			sessionId: "golden",
			sceneId: "scene-1",
			timeMicroseconds: Math.round((golden.tick * 1_000_000) / 120_000),
			width: golden.canvas.width,
			height: golden.canvas.height,
		} as never,
		goldenMediaAssets(),
	);

	const layers = prepared.frame.items.filter(
		(item) => (item as { type: string }).type === "layer",
	) as {
		textureId: string;
		opacity: number;
		blendMode: string;
		transform: ExpectedTransform;
	}[];
	expect(layers.length).toBe(golden.expectedLayers.length);

	// Opaque texture identities do not affect the fixture's bottom-to-top order.
	layers.forEach((layer, index) => {
		const expected = golden.expectedLayers[index];
		expect(layer.opacity).toBeCloseTo(expected.opacity, 5);
		expect(layer.blendMode).toBe(expected.blendMode);
		for (const [key, value] of Object.entries(expected.transform)) {
			const actual = (layer.transform as unknown as Record<string, unknown>)[
				key
			];
			if (typeof value === "number") {
				expect(actual as number).toBeCloseTo(value, 4);
			} else {
				expect(actual).toBe(value);
			}
		}
	});

	expect(prepared.frame.clear.color).toEqual(golden.expectedClear.color);
	expect(prepared.frame.time).toBeCloseTo(golden.expectedTime, 6);
});
