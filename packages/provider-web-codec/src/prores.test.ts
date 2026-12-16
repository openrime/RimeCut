import { describe, expect, test } from "bun:test";
import { isProresCodec, probeVideoDecoderConfig } from "./prores";

describe("TurboRes ProRes VideoDecoder adapter", () => {
	test("recognizes supported ProRes 422/4444 profiles and rejects RAW", () => {
		for (const fourCc of ["apco", "apcs", "apcn", "apch", "ap4h", "ap4x"]) {
			expect(isProresCodec(fourCc)).toBe(true);
		}
		expect(isProresCodec("aprn")).toBe(false);
		expect(isProresCodec("hvc1.1.6.L93.B0")).toBe(false);
	});

	test("probes supported ProRes profiles without native WebCodecs support", async () => {
		const result = await probeVideoDecoderConfig({
			codec: "apch",
			codedWidth: 1920,
			codedHeight: 1088,
		});
		expect(result.supported).toBe(true);
		expect(result.config.codec).toBe("apch");
	});
});
