import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { getTestPlatform } from "../helpers/editor";
type RuntimeProbeResult = {
	userAgent: string;
	url: string;
	capabilities: Record<string, unknown>;
};

const PLATFORM_NAMES: Record<string, string> = {
	web: "web",
	windows: "tauri-windows",
	macos: "tauri-macos",
	linux: "tauri-linux",
	ios: "tauri-ios",
	android: "tauri-android",
};

describe("Capability matrix", () => {
	it("records runtime capabilities with CI provenance", async function () {
		if (process.env.RIMECUT_CAPABILITY_MATRIX !== "1") {
			this.skip();
			return;
		}
		const platform = PLATFORM_NAMES[getTestPlatform()];
		if (!platform)
			throw new Error(`unsupported E2E platform: ${getTestPlatform()}`);
		const commitSha = process.env.CI_COMMIT_SHA;
		const pipelineId = process.env.CI_PIPELINE_ID;
		const jobId = process.env.CI_JOB_ID;
		if (!commitSha || !pipelineId || !jobId) {
			throw new Error(
				"CI_COMMIT_SHA, CI_PIPELINE_ID, and CI_JOB_ID are required for capability matrix evidence",
			);
		}

		await browser.url("/projects");
		await browser.pause(1000);
		const result = (await browser.executeAsync(async (done) => {
			const wasmSimd = (() => {
				try {
					return WebAssembly.validate(
						new Uint8Array([
							0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123, 3, 2, 1, 0,
							10, 10, 1, 8, 0, 65, 0, 253, 15, 253, 98, 11,
						]),
					);
				} catch {
					return false;
				}
			})();
			const probeVideoDecoder = async (codec: string) => {
				if (typeof VideoDecoder === "undefined") return false;
				try {
					return (
						(
							await VideoDecoder.isConfigSupported({
								codec,
								codedWidth: 3840,
								codedHeight: 2160,
							} as VideoDecoderConfig)
						).supported === true
					);
				} catch {
					return false;
				}
			};
			const probeVideoEncoder = async (codec: string) => {
				if (typeof VideoEncoder === "undefined") return "unsupported";
				const base = {
					codec,
					width: 1920,
					height: 1080,
					bitrate: 8_000_000,
					framerate: 30,
				};
				for (const [acceleration, status] of [
					["prefer-hardware", "hw"],
					["prefer-software", "sw"],
				] as const) {
					try {
						const result = await VideoEncoder.isConfigSupported({
							...base,
							hardwareAcceleration: acceleration,
						} as VideoEncoderConfig);
						if (result.supported) return status;
					} catch {
						// Try the next acceleration preference.
					}
				}
				return "unsupported";
			};
			const read = async () => {
				const gpu =
					"gpu" in navigator
						? await navigator.gpu
								.requestAdapter()
								.then((adapter) =>
									adapter
										? {
												available: true,
												vendor: adapter.info.vendor || "",
												adapter: [
													adapter.info.vendor,
													adapter.info.architecture,
													adapter.info.device,
												]
													.filter(Boolean)
													.join(" "),
											}
										: { available: false, vendor: "", adapter: "" },
								)
								.catch(() => ({ available: false, vendor: "", adapter: "" }))
						: { available: false, vendor: "", adapter: "" };
				const [h264Decode, h265Decode, h264Encode, h265Encode] =
					await Promise.all([
						probeVideoDecoder("avc1.640033"),
						probeVideoDecoder("hev1.1.6.L186.80"),
						probeVideoEncoder("avc1.640033"),
						probeVideoEncoder("hev1.1.6.L186.80"),
					]);
				const [ort, model] = await Promise.all([
					fetch("/ort/ort.min.js")
						.then((response) => response.ok)
						.catch(() => false),
					fetch("/models/yolov8n.onnx", { method: "HEAD" })
						.then((response) => response.ok)
						.catch(() => false),
				]);
				done({
					userAgent: navigator.userAgent,
					url: location.href,
					capabilities: {
						webgpu: gpu,
						wasm: {
							available: typeof WebAssembly !== "undefined",
							simd: wasmSimd,
							threads: typeof SharedArrayBuffer !== "undefined",
						},
						webcodecs: {
							available: typeof VideoDecoder !== "undefined",
							h264Decode,
							h265Decode,
							h264Encode,
							h265Encode,
						},
						offscreenCanvas: typeof OffscreenCanvas !== "undefined",
						ortAsset: ort,
						trackingModel: model,
					},
				});
			};
			await read();
		})) as RuntimeProbeResult;
		const resultsDirectory = resolve(
			process.env.RIMECUT_E2E_RESULTS || "./e2e-results",
		);
		const outputDirectory = join(resultsDirectory, "capability-matrix");
		mkdirSync(outputDirectory, { recursive: true });
		writeFileSync(
			join(outputDirectory, `${platform}.json`),
			`${JSON.stringify(
				{
					schemaVersion: 1,
					platform,
					commitSha,
					pipelineId,
					jobId,
					capturedAt: new Date().toISOString(),
					runtime: { userAgent: result.userAgent, url: result.url },
					capabilities: result.capabilities,
				},
				null,
				2,
			)}\n`,
		);
	});
});
