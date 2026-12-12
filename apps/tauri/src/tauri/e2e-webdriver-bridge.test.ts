import { describe, expect, it, mock } from "bun:test";
import {
	createRimeCutE2eWebdriverBridge,
	type TrackingSmokeCommands,
} from "./e2e-webdriver-bridge";
import { createNativeBinaryInvoker } from "./native-plugin";

describe("e2e WebDriver tracking bridge", () => {
	it("creates RFT1 bytes in the bundle realm and uses only fixed production commands", async () => {
		let bridgePayload: Uint8Array | undefined;
		let commandBody: Uint8Array | undefined;
		const getStatus = mock(async () => ({ loaded: true, error: undefined }));
		const invoke = mock(async () => ({
			kind: "ready" as const,
			resolvedBackend: { backendKind: "LiteRtV2" },
		}));
		const commandInvoker = mock(async (_command: string, body: unknown) => {
			commandBody = body as Uint8Array;
			return new TextEncoder().encode("[]").buffer;
		});
		const productionBinaryInvoker = createNativeBinaryInvoker(
			commandInvoker as typeof import("./commands").invokeCommand,
		);
		const invokeBinary = mock(
			async (
				pluginId: "tracking",
				command: "tracker_detect_rgba_binary_v1",
				payload: Uint8Array,
			) => {
				bridgePayload = payload;
				return productionBinaryInvoker(pluginId, command, payload);
			},
		);
		const commands: TrackingSmokeCommands = {
			getStatus,
			invoke,
			invokeBinary,
		};

		const result = await createRimeCutE2eWebdriverBridge(
			commands,
			"android",
		).runTrackingSmoke();

		expect(getStatus).toHaveBeenCalledWith("tracking");
		expect(invoke).toHaveBeenCalledWith("tracking", "tracker_initialize_v2");
		expect(invokeBinary).toHaveBeenCalledWith(
			"tracking",
			"tracker_detect_rgba_binary_v1",
			bridgePayload,
		);
		expect(commandInvoker).toHaveBeenCalledTimes(1);
		expect(commandInvoker).toHaveBeenCalledWith(
			"native_plugin_invoke_binary",
			bridgePayload,
			{
				headers: {
					"x-rimecut-plugin-id": "tracking",
					"x-rimecut-plugin-command": "tracker_detect_rgba_binary_v1",
					"x-rimecut-binary-abi": "2",
				},
			},
		);
		expect(commandBody).toBe(bridgePayload);
		expect(bridgePayload).toBeInstanceOf(Uint8Array);
		expect(Array.from(bridgePayload?.slice(0, 4) ?? [])).toEqual([
			0x52, 0x46, 0x54, 0x31,
		]);
		expect(bridgePayload?.byteLength).toBe(20 + 64 * 64 * 4);
		expect(result).toMatchObject({
			status: { loaded: true },
			outcome: { kind: "ready" },
			inference: {
				transport: "RFT1-binary-v1",
				detectionCount: 0,
				frameBytes: 64 * 64 * 4,
			},
		});
		expect(result.inference.nonZeroBytes).toBeGreaterThan(0);
	});

	it("reports the actual desktop platform when initialization selects Web fallback", async () => {
		const failure = {
			code: "native_plugin_missing",
			stage: "plugin_load",
			message: "native plugin not loaded: tracking",
			attemptedBackend: "onnx-runtime",
		};
		const invokeBinary = mock(async () => new Uint8Array());
		const bridge = createRimeCutE2eWebdriverBridge(
			{
				getStatus: mock(async () => ({
					loaded: false,
					error: failure.message,
				})),
				invoke: mock(async () => ({
					kind: "useWebFallback" as const,
					failure,
				})),
				invokeBinary,
			},
			"linux",
		);

		await expect(bridge.runTrackingSmoke()).rejects.toMatchObject({
			diagnostic: {
				code: failure.code,
				stage: failure.stage,
				message: failure.message,
				backend: failure.attemptedBackend,
				platform: "linux",
			},
		});
		expect(invokeBinary).not.toHaveBeenCalled();
	});
});
it("normalizes the Darwin build platform for diagnostics", async () => {
	const failure = {
		code: "native_plugin_missing",
		stage: "plugin_load",
		message: "native plugin not loaded: tracking",
		attemptedBackend: "onnx-runtime",
	};
	const bridge = createRimeCutE2eWebdriverBridge(
		{
			getStatus: mock(async () => ({ loaded: false, error: failure.message })),
			invoke: mock(async () => ({ kind: "useWebFallback" as const, failure })),
			invokeBinary: mock(async () => new Uint8Array()),
		},
		"darwin",
	);

	await expect(bridge.runTrackingSmoke()).rejects.toMatchObject({
		diagnostic: { platform: "macos" },
	});
});
