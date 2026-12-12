import { describe, expect, mock, test } from "bun:test";
import type { TemplateAsset } from "@/lib/templates/types";
import {
	resolveTemplateAssetBlob,
	resolveTemplateVideoSamplingAsset,
} from "@/lib/templates/asset-source";

function embeddedAsset(): TemplateAsset {
	return {
		id: "m-1",
		type: "video",
		name: "small.mp4",
		placeholder: false,
		embedded: "data:video/mp4;base64,dmlkZW8=",
	};
}

function opfsBackedAsset(overrides?: Partial<TemplateAsset>): TemplateAsset {
	return {
		id: "m-big",
		type: "video",
		name: "big.mp4",
		placeholder: false,
		size: 1024,
		sourceProjectId: "prj-origin",
		...overrides,
	};
}

describe("resolveTemplateAssetBlob", () => {
	test("decodes embedded data URI to a Blob", async () => {
		const blob = await resolveTemplateAssetBlob({
			asset: embeddedAsset(),
			loadMediaAsset: mock(async () => null),
		});
		expect(blob).not.toBeNull();
		if (!blob) return;
		expect(blob.type).toBe("video/mp4");
		expect(new Uint8Array(await blob.arrayBuffer())).toEqual(
			new Uint8Array([118, 105, 100, 101, 111]), // "video"
		);
	});
	test("rejects assets over the inline-blob guard without reading", async () => {
		const load = mock(async () => null);
		const blob = await resolveTemplateAssetBlob({
			asset: opfsBackedAsset({ size: 8 * 1024 * 1024 * 1024 }),
			loadMediaAsset: load,
		});
		expect(blob).toBeNull();
		expect(load).not.toHaveBeenCalled();
	});

	test("falls back to the source project's OPFS file when url is dead", async () => {
		const load = mock(async () => {
			const file = new File(["big-bytes"], "big.mp4", {
				type: "video/mp4",
			});
			return {
				id: "m-big",
				name: "big.mp4",
				type: "video",
				size: file.size,
				lastModified: 0,
				source: { kind: "file", file },
			} as const;
		});

		const blob = await resolveTemplateAssetBlob({
			asset: opfsBackedAsset(),
			loadMediaAsset: load,
		});

		expect(load).toHaveBeenCalledWith("prj-origin", "m-big");
		expect(blob).not.toBeNull();
		expect(await blob?.text()).toBe("big-bytes");
	});

	test("returns null when the origin media asset is gone", async () => {
		const blob = await resolveTemplateAssetBlob({
			asset: opfsBackedAsset(),
			loadMediaAsset: mock(async () => null),
		});
		expect(blob).toBeNull();
	});

	test("returns null for placeholders and assets without any source", async () => {
		const placeholder = { ...opfsBackedAsset(), placeholder: true };
		const noSource = { ...opfsBackedAsset(), sourceProjectId: undefined };
		const load = mock(async () => null);

		expect(
			await resolveTemplateAssetBlob({
				asset: placeholder,
				loadMediaAsset: load,
			}),
		).toBeNull();
		expect(
			await resolveTemplateAssetBlob({ asset: noSource, loadMediaAsset: load }),
		).toBeNull();
		expect(load).not.toHaveBeenCalled();
	});

	test("falls back to readBlob for native-path origin media", async () => {
		const nativeAsset = {
			id: "m-native",
			name: "native.mov",
			type: "video",
			size: 900,
			lastModified: 0,
			source: { kind: "native-path", path: "/media/native.mov" },
		} as const;
		const load = mock(async () => nativeAsset);
		const readBlob = mock(async (source: unknown) => {
			if (
				!!source &&
				typeof source === "object" &&
				"kind" in source &&
				source.kind === "native-path"
			) {
				return new File(["native-big"], "native.mov", {
					type: "video/quicktime",
				});
			}
			throw new Error("unreadable");
		});

		const blob = await resolveTemplateAssetBlob({
			asset: opfsBackedAsset(),
			loadMediaAsset: load,
			readBlob,
		});

		expect(blob).not.toBeNull();
		expect(await blob?.text()).toBe("native-big");
	});
});

test("a URL-only packaged video can become a Worker file source without a project asset", async () => {
	const originalFetch = globalThis.fetch;
	const fetchMock = mock(
		async () =>
			new Response(
				new ReadableStream({
					start(stream) {
						stream.enqueue(new TextEncoder().encode("video"));
						stream.close();
					},
				}),
				{ headers: { "content-type": "video/mp4" } },
			),
	);
	globalThis.fetch = Object.assign(fetchMock, {
		preconnect: originalFetch.preconnect,
	});
	try {
		const loadMediaAsset = mock(async () => null);
		const asset = await resolveTemplateVideoSamplingAsset({
			asset: {
				id: "url-only",
				type: "video",
				name: "clip.mp4",
				url: "https://example.test/clip.mp4",
				placeholder: false,
			},
			loadMediaAsset,
			signal: new AbortController().signal,
		});
		expect(asset?.source.kind).toBe("file");
		if (asset?.source.kind === "file")
			expect(await asset.source.file.text()).toBe("video");
		expect(loadMediaAsset).not.toHaveBeenCalled();
	} finally {
		globalThis.fetch = originalFetch;
	}
});

test("template poster resolution cancels an in-flight URL body and rejects declared oversized files", async () => {
	const originalFetch = globalThis.fetch;
	let cancelled = false;
	const controller = new AbortController();
	const fetchMock = mock(
		async () =>
			new Response(
				new ReadableStream({
					start(stream) {
						stream.enqueue(new Uint8Array([1]));
						controller.abort(new DOMException("poster hidden", "AbortError"));
					},
					cancel() {
						cancelled = true;
					},
				}),
			),
	);
	globalThis.fetch = Object.assign(fetchMock, {
		preconnect: originalFetch.preconnect,
	});
	try {
		const asset = {
			id: "url",
			type: "video" as const,
			name: "clip.mp4",
			url: "https://example.test/clip.mp4",
			placeholder: false,
		};
		const loadMediaAsset = mock(async () => null);
		await expect(
			resolveTemplateVideoSamplingAsset({
				asset,
				loadMediaAsset,
				signal: controller.signal,
			}),
		).rejects.toThrow("poster hidden");
		expect(cancelled).toBe(true);
		expect(
			await resolveTemplateVideoSamplingAsset({
				asset: { ...asset, size: 513 * 1024 * 1024 },
				loadMediaAsset,
				signal: new AbortController().signal,
			}),
		).toBeNull();
		expect(fetchMock).toHaveBeenCalledTimes(1);
	} finally {
		globalThis.fetch = originalFetch;
	}
});
