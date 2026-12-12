import { afterEach, expect, mock, spyOn, test } from "bun:test";
import { exportImageAsset } from "../export-image-asset";
import { mediaInputSourceAdapter } from "../input-source";
import * as saveTarget from "@/lib/export/save-target";
import type { MediaAsset } from "../types";

const image = new File(
	[new Uint8Array([137, 80, 78, 71, 1, 2, 3])],
	"Freeze.png",
	{
		type: "image/png",
	},
);
const asset: MediaAsset = {
	id: "freeze-media-id",
	name: image.name,
	type: "image",
	size: image.size,
	lastModified: image.lastModified,
	source: { kind: "file", file: image },
};

afterEach(() => mock.restore());

test("exports the existing image bytes without rendering a new frame", async () => {
	const target = { filename: "chosen.png", handle: "C:/images/chosen.png" };
	const pick = spyOn(saveTarget, "pickExportSaveTarget").mockResolvedValue(
		target,
	);
	const write = spyOn(saveTarget, "writeExportBlob").mockResolvedValue();
	expect(await exportImageAsset(asset)).toBe("chosen.png");
	expect(pick).toHaveBeenCalledWith({
		suggestedName: "Freeze.png",
		extension: ".png",
		mimeType: "image/png",
	});
	expect(write).toHaveBeenCalledWith({ target, blob: image });
});

test("cancelling the destination skips source reading and writing", async () => {
	spyOn(saveTarget, "pickExportSaveTarget").mockResolvedValue(null);
	const read = spyOn(mediaInputSourceAdapter, "readBlob");
	const write = spyOn(saveTarget, "writeExportBlob");
	expect(await exportImageAsset(asset)).toBeNull();
	expect(read).not.toHaveBeenCalled();
	expect(write).not.toHaveBeenCalled();
});

test("a native image source is read through the host adapter and errors propagate", async () => {
	spyOn(saveTarget, "pickExportSaveTarget").mockResolvedValue({
		filename: "chosen.png",
		handle: "C:/images/chosen.png",
	});
	const source = { kind: "native-path" as const, path: "C:/media/Freeze.png" };
	const read = spyOn(mediaInputSourceAdapter, "readBlob").mockResolvedValue(
		image,
	);
	spyOn(saveTarget, "writeExportBlob").mockRejectedValue(
		new Error("Disk full"),
	);
	await expect(exportImageAsset({ ...asset, source })).rejects.toThrow(
		"Disk full",
	);
	expect(read).toHaveBeenCalledWith(source);
});
