import { expect, test } from "bun:test";
import {
	needsFrameCenterCorrections,
	readPanoramaStitchSettings,
} from "../contracts";

test("the fusion experiment uses the optical flow calibration and color controls", () => {
	const params = {
		"panorama.opflow.colorCorrection.enabled": true,
		"panorama.opflow.colorCorrection.method": "disflow",
	};
	expect(needsFrameCenterCorrections("opflow-fusion")).toBe(true);
	expect(readPanoramaStitchSettings(params, "opflow-fusion")).toEqual(
		readPanoramaStitchSettings(params, "opflow"),
	);
});
