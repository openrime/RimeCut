import { describe, expect, it, mock } from "bun:test";
import {
	createNativeBinaryInvoker,
	describeNativeBinaryBase64Invocation,
	describeNativeBinaryInvocation,
	isAndroidRawBodyTransportError,
} from "./native-plugin";

describe("invokeNativeBinary", () => {
	it("passes an opaque Uint8Array as the raw IPC body", () => {
		const payload = new Uint8Array([0, 255, 128, 1]);
		expect(
			describeNativeBinaryInvocation("native-codec", "transfer", payload),
		).toEqual({
			command: "native_plugin_invoke_binary",
			body: payload,
			options: {
				headers: {
					"x-rimecut-plugin-id": "native-codec",
					"x-rimecut-plugin-command": "transfer",
					"x-rimecut-binary-abi": "2",
				},
			},
		});
	});

	it("delegates the opaque body through the production binary wrapper", async () => {
		const payload = new Uint8Array([0, 255, 128, 1]);
		const response = new Uint8Array([9, 8, 7]);
		const commandInvoker = mock(async () => response.buffer);
		const invokeNativeBinary = createNativeBinaryInvoker(
			commandInvoker as typeof import("./commands").invokeCommand,
		);

		expect(
			Array.from(await invokeNativeBinary("native-codec", "transfer", payload)),
		).toEqual(Array.from(response));
		expect(commandInvoker).toHaveBeenCalledWith(
			"native_plugin_invoke_binary",
			payload,
			{
				headers: {
					"x-rimecut-plugin-id": "native-codec",
					"x-rimecut-plugin-command": "transfer",
					"x-rimecut-binary-abi": "2",
				},
			},
		);
	});

	it("falls back once to the strict Android base64 envelope and caches it", async () => {
		const payload = new Uint8Array([0, 255, 128, 1]);
		const response = new Uint8Array([9, 8, 7]);
		let rawCalls = 0;
		let base64Calls = 0;
		const commandInvoker = mock(async (command: string, args: unknown) => {
			if (command === "native_plugin_invoke_binary") {
				rawCalls += 1;
				throw new Error("expected raw binary body");
			}
			base64Calls += 1;
			expect(command).toBe("native_plugin_invoke_binary_base64");
			expect(args).toEqual(
				describeNativeBinaryBase64Invocation("tracking", "detect", payload)
					.args,
			);
			return "CQgH";
		});
		const invokeNativeBinary = createNativeBinaryInvoker(
			commandInvoker as typeof import("./commands").invokeCommand,
			"android",
		);

		expect(
			Array.from(await invokeNativeBinary("tracking", "detect", payload)),
		).toEqual(Array.from(response));
		expect(
			Array.from(await invokeNativeBinary("tracking", "detect", payload)),
		).toEqual(Array.from(response));
		expect(rawCalls).toBe(1);
		expect(base64Calls).toBe(2);
	});

	it("shares the Android transport probe across concurrent calls", async () => {
		const payloadA = new Uint8Array([1, 2, 3]);
		const payloadB = new Uint8Array([4, 5, 6]);
		let releaseRaw: ((error: Error) => void) | undefined;
		const rawRejected = new Promise<never>((_, reject) => {
			releaseRaw = reject;
		});
		let rawCalls = 0;
		let base64Calls = 0;
		const commandInvoker = mock(async (command: string) => {
			if (command === "native_plugin_invoke_binary") {
				rawCalls += 1;
				return rawRejected;
			}
			base64Calls += 1;
			return "CQgH";
		});
		const invokeNativeBinary = createNativeBinaryInvoker(
			commandInvoker as typeof import("./commands").invokeCommand,
			"android",
		);
		const first = invokeNativeBinary("tracking", "detect-a", payloadA);
		const second = invokeNativeBinary("tracking", "detect-b", payloadB);
		releaseRaw?.(new Error("expected raw binary body"));

		expect(Array.from(await first)).toEqual([9, 8, 7]);
		expect(Array.from(await second)).toEqual([9, 8, 7]);
		expect(rawCalls).toBe(1);
		expect(base64Calls).toBe(2);
	});

	it("does not fallback on Android for unrelated native errors", async () => {
		const commandInvoker = mock(async () => {
			throw new Error("native plugin not loaded: tracking");
		});
		const invokeNativeBinary = createNativeBinaryInvoker(
			commandInvoker as typeof import("./commands").invokeCommand,
			"android",
		);

		await expect(
			invokeNativeBinary("tracking", "detect", new Uint8Array([1])),
		).rejects.toThrow("native plugin not loaded: tracking");
		expect(commandInvoker).toHaveBeenCalledTimes(1);
	});

	it("rejects malformed base64 responses and keeps the raw desktop path", async () => {
		const androidInvoker = createNativeBinaryInvoker(
			mock(async (command: string) => {
				if (command === "native_plugin_invoke_binary") {
					throw new Error("expected raw binary body");
				}
				return "not-base64";
			}) as typeof import("./commands").invokeCommand,
			"android",
		);
		await expect(
			androidInvoker("tracking", "detect", new Uint8Array([1])),
		).rejects.toThrow("invalid base64 binary response");

		const desktopCommandInvoker = mock(async () => {
			throw new Error("expected raw binary body");
		});
		const desktopInvoker = createNativeBinaryInvoker(
			desktopCommandInvoker as typeof import("./commands").invokeCommand,
			"linux",
		);
		await expect(
			desktopInvoker("tracking", "detect", new Uint8Array([1])),
		).rejects.toThrow("expected raw binary body");
		expect(desktopCommandInvoker).toHaveBeenCalledTimes(1);
	});

	it("passes the tracking RFT1 command through the same ABI version", () => {
		const payload = new Uint8Array([
			0x52, 0x46, 0x54, 0x31, 1, 0, 0, 0, 1, 0, 0, 0,
		]);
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

	it("describes the Android envelope without changing RFT1 bytes", () => {
		const payload = new Uint8Array([0x52, 0x46, 0x54, 0x31, 1, 0, 0, 0, 0xff]);
		expect(
			describeNativeBinaryBase64Invocation(
				"tracking",
				"tracker_detect_rgba_binary_v1",
				payload,
			),
		).toEqual({
			command: "native_plugin_invoke_binary_base64",
			args: { payloadBase64: "UkZUMQEAAAD/" },
			options: {
				headers: {
					"x-rimecut-plugin-id": "tracking",
					"x-rimecut-plugin-command": "tracker_detect_rgba_binary_v1",
					"x-rimecut-binary-abi": "2",
				},
			},
		});
	});

	it("recognizes only the raw-body transport boundary", () => {
		expect(isAndroidRawBodyTransportError("expected raw binary body")).toBe(
			true,
		);
		expect(
			isAndroidRawBodyTransportError(
				'expected raw binary body when running "execute/async" with method "POST"',
			),
		).toBe(true);
		expect(isAndroidRawBodyTransportError("native plugin not loaded")).toBe(
			false,
		);
	});

	it("does not replace shared Tauri core exports", async () => {
		const tauriCore = await import("@tauri-apps/api/core");
		expect(tauriCore.Resource).toBeFunction();
		expect(tauriCore.Channel).toBeFunction();
	});
});
