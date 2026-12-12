import { expect, test } from "bun:test";
import type { MediaAsset } from "@/lib/media/types";
import {
	getWorkerExportContext,
	setWorkerExportFrameRuntimes,
	setWorkerExportMediaAssets,
} from "./worker-export-context";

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
