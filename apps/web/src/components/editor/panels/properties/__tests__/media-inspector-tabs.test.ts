import { describe, expect, test } from "bun:test";
import {
	collectMediaInspectorTabs,
	effectiveMediaInspectorTab,
} from "../components/media-inspector-tabs";

describe("media inspector plugin contributions", () => {
	const diagnostics = {
		id: "diagnostics",
		label: "Diagnostics",
		content: null,
	};
	const info = { id: "info", label: "Info", content: null };
	test("deduplicates contributed tabs and ignores the removed sphere preference", () => {
		const tabs = collectMediaInspectorTabs([diagnostics, diagnostics, info]);
		expect(tabs).toEqual([diagnostics, info]);
		expect(effectiveMediaInspectorTab(tabs, "panorama-sphere")).toBe(
			diagnostics,
		);
		expect(effectiveMediaInspectorTab([], "panorama-sphere")).toBeUndefined();
	});
});
