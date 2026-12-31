import { expect, test } from "bun:test";
import { sourceInstanceKey } from "@rimecut/api/plugin";
import { VideoCache } from "../../services/video-cache/service";
import type { MediaAsset } from "@/lib/media/types";
import {
	bindExportPairs,
	getWorkerExportContext,
	pairReader,
	setWorkerExportFrameRuntimes,
	setWorkerExportMediaAssets,
} from "./worker-export-context";

test("rear frames follow the front decoder owner through overlapping exports", async () => {
	const preview = { getDualFrameAtSync: () => null };
	const a = VideoCache.createExportSession();
	const b = VideoCache.createExportSession();
	const key = (id: string) => sourceInstanceKey(id, "same-clip");
	const read = (id: string) => pairReader(key(id), preview);
	const offA = bindExportPairs("export-a", a);
	const offB = bindExportPairs("export-b", b);
	try {
		expect(read("export-a")).toBe(a);
		expect(read("export-b")).toBe(b);
		expect(read("preview")).toBe(preview);
		expect(pairReader(undefined, preview)).toBe(preview);
		expect(() => bindExportPairs("export-a", b)).toThrow();
		offA();
		expect(read("export-a")).toBe(preview);
		expect(read("export-b")).toBe(b);
		expect(
			b.getDualFrameAtSync({
				mediaId: "x",
				instanceKey: key("export-b"),
				time: 1,
			}),
		).toBeNull();
	} finally {
		offA();
		offB();
		await Promise.all([a.dispose(), b.dispose()]);
	}
});

test("captures export inputs independently from later registry replacement", () => {
	const assets: MediaAsset[] = [];
	setWorkerExportMediaAssets(assets);
	setWorkerExportFrameRuntimes({});
	const first = getWorkerExportContext();
	setWorkerExportMediaAssets([]);
	setWorkerExportFrameRuntimes({});
	const second = getWorkerExportContext();
	expect(first.mediaAssets).not.toBe(assets);
	expect(second.frameRuntimes).not.toBe(first.frameRuntimes);
	setWorkerExportFrameRuntimes({});
	setWorkerExportMediaAssets([]);
});
