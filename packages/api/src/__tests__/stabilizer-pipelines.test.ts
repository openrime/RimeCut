import { describe, expect, test } from "bun:test";
import type {
	RollingShutterCorrectionOptions,
	StabilizerCorrectionOptions,
} from "../pipelines";

describe("stabilizer correction mode contract", () => {
	test("accepts offline and causal modes", () => {
		const correction: StabilizerCorrectionOptions = {
			readoutTimeMs: 0,
			mode: "online",
		};
		const rolling: RollingShutterCorrectionOptions = {
			readoutTimeMs: 1,
			direction: 1,
			sampleCount: 2,
			mode: "semi-online",
		};
		expect(correction.mode).toBe("online");
		expect(rolling.mode).toBe("semi-online");
	});
});
