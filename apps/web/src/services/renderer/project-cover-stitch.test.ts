import { expect, test } from "bun:test";
import { projectCoverStitchOverride } from "./project-cover-stitch";

test("only independent Web covers bypass Worker detectors", () => {
	for (const mode of ["nn-features", "opflow-fusion"]) {
		expect(projectCoverStitchOverride(true, mode)).toBe("direct");
		expect(projectCoverStitchOverride(false, mode)).toBeUndefined();
		expect(projectCoverStitchOverride(undefined, mode)).toBeUndefined();
	}
	for (const mode of ["opflow", "direct", "other", undefined]) {
		expect(projectCoverStitchOverride(true, mode)).toBeUndefined();
	}
});
