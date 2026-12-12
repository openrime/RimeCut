import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { resolveE2eExcludes, resolveE2eTimeout } from "./config-values";
import type { Frameworks } from "@wdio/types";

const resultsDirectory = resolve(
	process.env.RIMECUT_E2E_RESULTS || "./e2e-results",
);
const webdriverPort = Number.parseInt(
	process.env.RIMECUT_E2E_PORT || process.env.RIMECUT_WEBDRIVER_PORT || "4445",
	10,
);
const defaultSpecs = ["./specs/**/*.test.ts"];
if (process.env.RIMECUT_E2E_PLATFORM === "windows") {
	defaultSpecs.push("./windows-specs/**/*.test.ts");
}
const specs: WebdriverIO.Config["specs"] = process.env.RIMECUT_E2E_SPECS
	? process.env.RIMECUT_E2E_SPECS.split(",").map((spec) => spec.trim())
	: process.env.RIMECUT_E2E_SINGLE_SESSION === "1"
		? [defaultSpecs]
		: defaultSpecs;
const exclude = resolveE2eExcludes(process.env);
const mochaTimeout = resolveE2eTimeout(process.env);
const hookDiagnosticDelay = 60_000;
const shouldCaptureHookProgress =
	process.env.RIMECUT_E2E_PLATFORM !== "android";
mkdirSync(resultsDirectory, { recursive: true });

if (
	!Number.isInteger(webdriverPort) ||
	webdriverPort < 1 ||
	webdriverPort > 65535
) {
	throw new Error(`invalid WebDriver port: ${webdriverPort}`);
}

interface MediaDiagnostic {
	id?: string;
	name?: string;
	type?: string;
	width?: number;
	height?: number;
	duration?: number;
	fps?: number;
	panoramic?: unknown;
	source?: unknown;
}

function diagnosticName(title: string) {
	return title.replace(/[^a-z0-9._-]+/gi, "-").replace(/^-|-$/g, "");
}

async function captureFailureDiagnostics(name: string) {
	try {
		await browser.saveScreenshot(join(resultsDirectory, `${name}.png`));
	} catch (error) {
		writeFileSync(
			join(resultsDirectory, `${name}-screenshot-error.txt`),
			String(error),
		);
	}
	try {
		const state = await browser.executeAsync(
			(
				done: (state: {
					url: string;
					text: string;
					html: string;
					visibilityState: DocumentVisibilityState;
					hasFocus: boolean;
					videoDecoderAvailable: boolean;
					storageEstimateAvailable: boolean;
					mediaMetadata: MediaDiagnostic[] | { error: string };
				}) => void,
			) => {
				const readState = async () => {
					const projectId =
						window.location.pathname.match(/^\/editor\/([^/]+)/)?.[1];
					const html =
						document.documentElement?.outerHTML?.slice(0, 500_000) ?? "";
					let mediaMetadata: MediaDiagnostic[] | { error: string } = [];
					if (projectId) {
						try {
							const records = await new Promise<MediaDiagnostic[]>(
								(resolve, reject) => {
									const request = indexedDB.open(
										`video-editor-media-${projectId}`,
										1,
									);
									request.onerror = () => reject(request.error);
									request.onsuccess = () => {
										const db = request.result;
										const read = db
											.transaction("media-metadata", "readonly")
											.objectStore("media-metadata")
											.getAll();
										read.onerror = () => reject(read.error);
										read.onsuccess = () =>
											resolve(read.result as MediaDiagnostic[]);
									};
								},
							);
							mediaMetadata = records.map((record) => ({
								id: record.id,
								name: record.name,
								type: record.type,
								width: record.width,
								height: record.height,
								duration: record.duration,
								fps: record.fps,
								panoramic: record.panoramic,
								source: record.source,
							}));
						} catch (error) {
							mediaMetadata = { error: String(error) };
						}
					}

					done({
						url: window.location.href,
						text: document.body?.innerText?.slice(0, 100_000) ?? "",
						visibilityState: document.visibilityState,
						hasFocus: document.hasFocus(),
						videoDecoderAvailable: typeof VideoDecoder !== "undefined",
						storageEstimateAvailable:
							typeof navigator.storage?.estimate === "function",
						html,
						mediaMetadata,
					});
				};

				readState().catch((error) =>
					done({
						url: window.location.href,
						text: document.body?.innerText?.slice(0, 100_000) ?? "",
						visibilityState: document.visibilityState,
						hasFocus: document.hasFocus(),
						videoDecoderAvailable: typeof VideoDecoder !== "undefined",
						storageEstimateAvailable:
							typeof navigator.storage?.estimate === "function",
						html: "",
						mediaMetadata: { error: String(error) },
					}),
				);
			},
		);
		writeFileSync(
			join(resultsDirectory, `${name}-page.json`),
			`${JSON.stringify(state, null, 2)}\n`,
		);
	} catch (error) {
		writeFileSync(
			join(resultsDirectory, `${name}-page-error.txt`),
			String(error),
		);
	}
}

interface PendingHookDiagnostic {
	name: string;
	timer: ReturnType<typeof setTimeout>;
	capture?: Promise<void>;
}

let pendingHookDiagnostic: PendingHookDiagnostic | undefined;

function hookDiagnosticName(test: Frameworks.Test, hookName: string) {
	return diagnosticName(
		[test.parent, hookName, test.title].filter(Boolean).join("-hook-"),
	);
}

export const config: WebdriverIO.Config = {
	runner: "local",
	hostname: "127.0.0.1",
	port: webdriverPort,
	baseUrl: process.env.BASE_URL || "http://127.0.0.1:5173",
	logLevel:
		(process.env.RIMECUT_E2E_LOG_LEVEL as WebdriverIO.Config["logLevel"]) ||
		"warn",
	specs,
	exclude,
	maxInstances: 1,

	capabilities: [{}],

	// Window positioning handled via TAURI env vars in run.sh (DISPLAY_OFFSET)

	framework: "mocha",
	mochaOpts: {
		ui: "bdd",
		timeout: mochaTimeout,
	},

	reporters: [
		"spec",
		[
			"junit",
			{
				outputDir: join(resultsDirectory, "junit"),
				outputFileFormat: (options) => `wdio-${options.cid}.xml`,
			},
		],
	],

	afterTest: async (test, _context, result) => {
		if (result.passed) return;
		const name = diagnosticName(test.title || "failed-test");
		await captureFailureDiagnostics(name);
	},

	beforeHook: (test, _context, hookName) => {
		if (!shouldCaptureHookProgress) return;
		const name = hookDiagnosticName(test, hookName) || "failed-hook";
		const diagnostic: PendingHookDiagnostic = {
			name,
			timer: setTimeout(() => {
				diagnostic.capture = captureFailureDiagnostics(name);
			}, hookDiagnosticDelay),
		};
		pendingHookDiagnostic = diagnostic;
	},

	afterHook: async (test, _context, result, hookName) => {
		const diagnostic = pendingHookDiagnostic;
		pendingHookDiagnostic = undefined;
		if (diagnostic) clearTimeout(diagnostic.timer);
		if (result.passed) {
			if (diagnostic?.capture) await diagnostic.capture;
			return;
		}
		if (!shouldCaptureHookProgress) return;
		const name = hookDiagnosticName(test, hookName) || "failed-hook";
		await (diagnostic?.capture ?? captureFailureDiagnostics(name));
	},
};
