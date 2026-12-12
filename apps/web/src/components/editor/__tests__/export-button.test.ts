import { describe, expect, test } from "bun:test";
import { shouldKeepExportDialogOpen } from "../export-button";

describe("export dialog dismissal policy", () => {
	test("keeps the dialog open while export is running", () => {
		expect(shouldKeepExportDialogOpen({ isExporting: true })).toBe(true);
	});

	test("allows dismissal after export is no longer running", () => {
		expect(shouldKeepExportDialogOpen({ isExporting: false })).toBe(false);
	});
});
