import { expect, test } from "bun:test";
import {
	classifyEncoderProbe,
	encoderCases,
} from "./windows-encoder-probe.mjs";

test("the probe covers production AVC/HEVC strings at 1080p and 4K", () => {
	expect(
		encoderCases.filter((item) => item.codec.startsWith("avc1")).length,
	).toBe(3);
	expect(
		encoderCases.some(
			(item) => item.codec === "hev1.1.6.L150.B0" && item.width === 3840,
		),
	).toBe(true);
});

test("support alone never counts as successful encoding", () => {
	expect(classifyEncoderProbe({ supported: false })).toBe("unsupported");
	expect(
		classifyEncoderProbe({
			supported: true,
			flushed: true,
			encodedChunks: 0,
			encodedBytes: 0,
		}),
	).toBe("no-output");
	expect(
		classifyEncoderProbe({
			supported: true,
			flushed: true,
			encodedChunks: 3,
			encodedBytes: 120,
		}),
	).toBe("encoded");
	expect(
		classifyEncoderProbe({
			supported: true,
			error: "flush failed",
			encodedChunks: 3,
			encodedBytes: 120,
		}),
	).toBe("error");
});
