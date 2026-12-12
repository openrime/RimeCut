import { describe, expect, it } from "bun:test";
import { describeNativeBinaryInvocation } from "./native-plugin";

describe("tracking binary IPC", () => {
	it("keeps RFT1 opaque and preserves binary ABI version 2", () => {
		const payload = new Uint8Array([0x52, 0x46, 0x54, 0x31, 0xff, 0x00]);
		expect(
			describeNativeBinaryInvocation(
				"tracking",
				"tracker_detect_rgba_binary_v1",
				payload,
			),
		).toEqual({
			command: "native_plugin_invoke_binary",
			body: payload,
			options: {
				headers: {
					"x-rimecut-plugin-id": "tracking",
					"x-rimecut-plugin-command": "tracker_detect_rgba_binary_v1",
					"x-rimecut-binary-abi": "2",
				},
			},
		});
	});
});
