import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const encoderCases = [
	{
		name: "h264-baseline-1080p",
		codec: "avc1.420028",
		width: 1920,
		height: 1080,
	},
	{ name: "h264-high-1080p", codec: "avc1.640032", width: 1920, height: 1080 },
	{ name: "h264-high-4k", codec: "avc1.640034", width: 3840, height: 2160 },
	{
		name: "hevc-hev1-1080p",
		codec: "hev1.1.6.L150.B0",
		width: 1920,
		height: 1080,
	},
	{
		name: "hevc-hvc1-1080p",
		codec: "hvc1.1.6.L150.B0",
		width: 1920,
		height: 1080,
	},
	{
		name: "hevc-hev1-4k",
		codec: "hev1.1.6.L150.B0",
		width: 3840,
		height: 2160,
	},
];

// Self-contained so this exact function runs inside the real browser.
export async function probeBrowserEncoders(cases) {
	const results = [];
	for (const item of cases) {
		for (const hardwareAcceleration of [
			"prefer-hardware",
			"prefer-software",
			"no-preference",
		]) {
			const config = {
				codec: item.codec,
				width: item.width,
				height: item.height,
				bitrate: 20_000_000,
				hardwareAcceleration,
			};
			const result = {
				name: item.name,
				config,
				supported: false,
				encodedChunks: 0,
				encodedBytes: 0,
				flushed: false,
			};
			let encoder;
			let timer;
			try {
				if (typeof VideoEncoder === "undefined")
					throw new Error("VideoEncoder unavailable");
				await Promise.race([
					(async () => {
						const support = await VideoEncoder.isConfigSupported(config);
						result.supported = support.supported === true;
						if (!result.supported) return;
						let rejectEncoder;
						const failed = new Promise((_, reject) => {
							rejectEncoder = reject;
						});
						encoder = new VideoEncoder({
							output(chunk, metadata) {
								result.encodedChunks++;
								result.encodedBytes += chunk.byteLength;
								if (metadata?.decoderConfig)
									result.decoderConfig = {
										codec: metadata.decoderConfig.codec,
										codedWidth: metadata.decoderConfig.codedWidth,
										codedHeight: metadata.decoderConfig.codedHeight,
									};
							},
							error(error) {
								rejectEncoder(error);
							},
						});
						encoder.configure(config);
						const canvas = new OffscreenCanvas(item.width, item.height);
						const context = canvas.getContext("2d");
						if (!context) throw new Error("2D context unavailable");
						for (let i = 0; i < 3; i++) {
							context.fillStyle = ["red", "green", "blue"][i];
							context.fillRect(0, 0, item.width, item.height);
							const frame = new VideoFrame(canvas, {
								timestamp: i * 33333,
								duration: 33333,
							});
							try {
								encoder.encode(frame, { keyFrame: i === 0 });
							} finally {
								frame.close();
							}
						}
						await Promise.race([encoder.flush(), failed]);
						result.flushed = true;
					})(),
					new Promise((_, reject) => {
						timer = setTimeout(
							() => reject(new Error("encoder probe deadline exceeded")),
							15000,
						);
					}),
				]);
			} catch (error) {
				result.error = String(error);
			} finally {
				clearTimeout(timer);
				if (encoder && encoder.state !== "closed") encoder.close();
			}
			results.push(result);
		}
	}
	return {
		userAgent: navigator.userAgent,
		secureContext: globalThis.isSecureContext,
		results,
	};
}

export function classifyEncoderProbe(result) {
	if (result.error) return "error";
	if (!result.supported) return "unsupported";
	return result.flushed && result.encodedChunks > 0 && result.encodedBytes > 0
		? "encoded"
		: "no-output";
}

async function main() {
	const binary = process.env.RIMECUT_CHROME_BINARY;
	const driver = process.env.RIMECUT_CHROMEDRIVER_BINARY;
	if (!binary || !driver)
		throw new Error("Chrome and ChromeDriver paths are required");
	const directory = path.resolve(
		process.env.RIMECUT_PROBE_RESULTS || "encoder-probe-results",
	);
	await mkdir(directory, { recursive: true });
	const server = createServer((_, response) => {
		response.setHeader("Content-Type", "text/html");
		response.end("<!doctype html><title>Encoder capability probe</title>");
	});
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	const port = 9518;
	const child = spawn(
		driver,
		[
			`--port=${port}`,
			"--allowed-ips=127.0.0.1",
			"--verbose",
			`--log-path=${path.join(directory, "driver.log")}`,
		],
		{ windowsHide: true, stdio: "ignore" },
	);
	let spawnError;
	child.on("error", (error) => {
		spawnError = error;
	});
	const request = async (route, body, method = "POST") => {
		const response = await fetch(`http://127.0.0.1:${port}${route}`, {
			method,
			...(body === undefined
				? {}
				: {
						headers: { "Content-Type": "application/json" },
						body: JSON.stringify(body),
					}),
			signal: AbortSignal.timeout(360000),
		});
		const payload = await response.json();
		if (!response.ok || payload.value?.error)
			throw new Error(JSON.stringify(payload.value));
		return payload.value;
	};
	try {
		const deadline = Date.now() + 15000;
		while (true) {
			if (spawnError) throw spawnError;
			try {
				await request("/status", undefined, "GET");
				break;
			} catch (error) {
				if (Date.now() > deadline) throw error;
				await new Promise((resolve) => setTimeout(resolve, 200));
			}
		}
		for (const mode of ["headless", "headed"]) {
			let session;
			try {
				const created = await request("/session", {
					capabilities: {
						alwaysMatch: {
							browserName: "chrome",
							"goog:chromeOptions": {
								binary,
								args: [
									"--no-first-run",
									"--no-default-browser-check",
									"--window-size=1600,1000",
									...(mode === "headless" ? ["--headless=new"] : []),
								],
							},
						},
					},
				});
				session = created.sessionId;
				await request(`/session/${session}/timeouts`, { script: 360000 });
				await request(`/session/${session}/url`, {
					url: `http://127.0.0.1:${server.address().port}`,
				});
				const report = await request(`/session/${session}/execute/async`, {
					script: `const done=arguments[arguments.length-1]; (${probeBrowserEncoders.toString()})(arguments[0]).then(done,error=>done({error:String(error)}));`,
					args: [encoderCases],
				});
				if (!Array.isArray(report.results))
					throw new Error(JSON.stringify(report));
				const evidence = {
					runnerOS: process.platform,
					runnerImage: process.env.ImageOS,
					runnerImageVersion: process.env.ImageVersion,
					sourceCommit: process.env.GITHUB_SHA,
					mode,
					capabilities: created.capabilities,
					...report,
				};
				await writeFile(
					path.join(directory, `${mode}.json`),
					JSON.stringify(evidence, null, 2),
				);
				for (const item of report.results)
					console.log(
						`${mode} ${item.name} ${item.config.hardwareAcceleration}: ${classifyEncoderProbe(item)} (${item.encodedChunks} chunks, ${item.encodedBytes} bytes)${item.error ? ` ${item.error}` : ""}`,
					);
			} finally {
				if (session) await request(`/session/${session}`, undefined, "DELETE");
			}
		}
	} finally {
		child.kill();
		server.close();
	}
}

if (
	process.argv[1] &&
	path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
)
	main().catch((error) => {
		console.error(error);
		process.exitCode = 1;
	});
