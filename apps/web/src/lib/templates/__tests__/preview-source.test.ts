import { describe, expect, test } from "bun:test";
import type { TemplateAsset, TemplateDefinition } from "../types";
import type { MediaAsset } from "@/lib/media/types";
import {
	isMissingTemplateThumbnail,
	pickPrimaryVideoAsset,
	pickTemplateClipVideo,
	previewWindowStartSec,
	PREVIEW_WINDOW_SEC,
} from "../preview-source";

function videoAsset(id: string, placeholder = false): TemplateAsset {
	return {
		id,
		type: "video",
		name: `${id}.mp4`,
		placeholder,
	};
}

function templateWithScene(
	assets: TemplateAsset[],
	mainElements: Array<{ type: string; mediaId: string; trimStart?: number }>,
): TemplateDefinition {
	return {
		id: "tpl-test",
		assets,
		scene: {
			tracks: {
				main: {
					id: "main",
					type: "video",
					elements: mainElements.map((el, i) => ({
						id: `el-${i}`,
						name: el.mediaId,
						startTime: 0,
						duration: 120_000,
						trimStart: (el.trimStart ?? 0) as never,
						...el,
					})),
				},
				overlay: [],
				audio: [],
			},
		},
	} as unknown as TemplateDefinition;
}

describe("pickPrimaryVideoAsset", () => {
	test("returns the first main-track video element with a packaged asset", () => {
		const assets = [videoAsset("m-bg"), videoAsset("m-hero")];
		const template = templateWithScene(assets, [
			{ type: "video", mediaId: "m-bg" },
			{ type: "video", mediaId: "m-hero" },
		]);
		expect(pickPrimaryVideoAsset({ template })?.id).toBe("m-bg");
	});

	test("skips elements whose mediaId has no packaged asset", () => {
		const assets = [videoAsset("m-hero")];
		const template = templateWithScene(assets, [
			{ type: "video", mediaId: "m-missing" },
			{ type: "video", mediaId: "m-hero" },
		]);
		expect(pickPrimaryVideoAsset({ template })?.id).toBe("m-hero");
	});

	test("falls back to the first non-placeholder packaged video when no main element matches", () => {
		const assets = [videoAsset("m-orphans"), videoAsset("m-orphan2")];
		const template = templateWithScene(assets, []);
		expect(pickPrimaryVideoAsset({ template })?.id).toBe("m-orphans");
	});

	test("ignores placeholder assets", () => {
		const template = templateWithScene(
			[videoAsset("m-ph", true)],
			[{ type: "video", mediaId: "m-ph" }],
		);
		expect(pickPrimaryVideoAsset({ template })).toBeNull();
	});

	test("returns null when assets are empty (builtin templates)", () => {
		const template = templateWithScene(
			[],
			[{ type: "video", mediaId: "asset-bg-placeholder" }],
		);
		expect(pickPrimaryVideoAsset({ template })).toBeNull();
	});
});
test("uses replacement video as the template clip thumbnail source", () => {
	const template = templateWithScene(
		[videoAsset("m-original")],
		[{ type: "video", mediaId: "m-original", trimStart: 120_000 }],
	);
	const original = {
		id: "m-original",
		type: "video",
		name: "old.mp4",
		size: 1,
		lastModified: 0,
		source: { kind: "file", file: new File(["old"], "old.mp4") },
	} satisfies MediaAsset;
	const replacement = {
		id: "m-new",
		type: "video",
		name: "new.mp4",
		size: 1,
		lastModified: 0,
		source: { kind: "file", file: new File(["new"], "new.mp4") },
	} satisfies MediaAsset;
	const selected = pickTemplateClipVideo({
		scene: template.scene,
		mediaAssets: [original, replacement],
		mediaOverrides: { "el-0": "m-new" },
	});
	expect(selected?.asset.id).toBe("m-new");
	expect(selected?.element.id).toBe("el-0");
});

test("uses overridden non-panorama video instead of the template source", () => {
	const template = templateWithScene(
		[videoAsset("m-original")],
		[{ type: "video", mediaId: "m-original" }],
	);
	const original = {
		id: "m-original",
		type: "video",
		name: "old.mp4",
		size: 1,
		lastModified: 0,
		source: { kind: "file", file: new File(["old"], "old.mp4") },
	} satisfies MediaAsset;
	const replacement = {
		id: "m-new",
		type: "video",
		name: "new.mp4",
		size: 1,
		lastModified: 0,
		source: { kind: "file", file: new File(["new"], "new.mp4") },
	} satisfies MediaAsset;
	expect(
		pickTemplateClipVideo({
			scene: template.scene,
			mediaAssets: [original, replacement],
			mediaOverrides: { "el-0": "m-new" },
		})?.asset.id,
	).toBe("m-new");
});

describe("previewWindowStartSec", () => {
	test("converts the owning element's trimStart ticks to seconds", () => {
		const assets = [videoAsset("m-bg")];
		const template = templateWithScene(assets, [
			{ type: "video", mediaId: "m-bg", trimStart: 240_000 },
		]);
		expect(previewWindowStartSec({ template, asset: assets[0] })).toBe(2);
	});

	test("returns 0 when the asset has no matching main element", () => {
		const assets = [videoAsset("m-bg")];
		const template = templateWithScene(assets, []);
		expect(previewWindowStartSec({ template, asset: assets[0] })).toBe(0);
	});
});
describe("isMissingTemplateThumbnail", () => {
	test("empty is missing", () => {
		expect(isMissingTemplateThumbnail("")).toBe(true);
		expect(isMissingTemplateThumbnail(undefined)).toBe(true);
	});

	test("the generic placeholder path is missing", () => {
		expect(isMissingTemplateThumbnail("/effects/template_thumb.webp")).toBe(
			true,
		);
	});

	test("a real thumbnail is not missing", () => {
		expect(isMissingTemplateThumbnail("data:image/jpeg;base64,abc")).toBe(
			false,
		);
		expect(isMissingTemplateThumbnail("blob:http://x/y")).toBe(false);
	});
});

describe("PREVIEW_WINDOW_SEC", () => {
	test("is 5 seconds", () => {
		expect(PREVIEW_WINDOW_SEC).toBe(5);
	});
});
