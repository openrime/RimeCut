import {
	installHeadlessStateDecoder,
	type HeadlessStateWindow,
} from "../helpers/headless-state";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

type ProviderSelection = {
	providerId: string;
	capabilityVersion: string;
};

type CapabilityDescriptor = {
	capability: string;
	providers: string[];
};

type SessionDescriptor = {
	sessionId: string;
	state: string;
	projectId: string;
	revision: { counter: number; hash: string };
	providers: Record<string, ProviderSelection>;
};

type ProviderSetEvidence = {
	nativeStatus: { loaded: boolean; error?: string | null };
	capabilities: CapabilityDescriptor[];
	session: SessionDescriptor;
	snapshot: {
		projectId: string;
		revision: { counter: number; hash: string };
		providers: Record<string, ProviderSelection>;
	};
	sessionsAfterDispose: SessionDescriptor[];
};

type ProviderSetProbeResult = ProviderSetEvidence | { error: string };

const runtimeCapabilities = ["runtime.media.codec/v1", "runtime.gpu.device/v1"];

describe("Windows optional ProviderSet runtime evidence", () => {
	it("loads the configured native plugin and completes its ProviderSet session", async function () {
		if (process.env.RIMECUT_PROVIDER_SET_EVIDENCE !== "1") {
			this.skip();
			return;
		}
		const publicCommit = process.env.RIMECUT_PUBLIC_COMMIT;
		const optionalCommit = process.env.RIMECUT_OPTIONAL_COMMIT;
		const nativePluginId = process.env.RIMECUT_NATIVE_PLUGIN_ID;
		const nativeProviderId = process.env.RIMECUT_NATIVE_PROVIDER_ID;
		if (
			!publicCommit ||
			!optionalCommit ||
			!nativePluginId ||
			!nativeProviderId
		) {
			throw new Error(
				"RIMECUT_PUBLIC_COMMIT, RIMECUT_OPTIONAL_COMMIT, RIMECUT_NATIVE_PLUGIN_ID, and RIMECUT_NATIVE_PROVIDER_ID are required for ProviderSet evidence",
			);
		}

		await browser.url("/projects");
		await installHeadlessStateDecoder();
		const evidence = (await browser.executeAsync(
			async (pluginId, providerId, capabilitiesUnderTest, done) => {
				try {
					const tauri = (
						window as typeof window & {
							__TAURI_INTERNALS__?: {
								invoke<T>(
									command: string,
									args?: Record<string, unknown>,
								): Promise<T>;
							};
						}
					).__TAURI_INTERNALS__;
					if (!tauri) throw new Error("Tauri IPC is unavailable");

					const nativeStatus = await tauri.invoke<{
						loaded: boolean;
						error?: string | null;
					}>("native_plugin_status", { pluginId });
					const capabilities = await tauri.invoke<CapabilityDescriptor[]>(
						"headless_list_capabilities",
					);
					const providers = Object.fromEntries(
						capabilitiesUnderTest.map((capability) => [
							capability,
							{ providerId, capabilityVersion: "v1" },
						]),
					);
					const document = {
						projectId: "windows-provider-set-evidence",
						schemaVersion: 2,
						revision: { counter: 0, hash: "0".repeat(64) },
						metadata: {
							title: "Windows ProviderSet evidence",
							createdAtMs: 0,
							updatedAtMs: 0,
							host: { platform: "windows", appVersion: "0.4.0" },
						},
						providers,
						timeline: {
							durationMicroseconds: 1,
							frameRateNumerator: 30,
							frameRateDenominator: 1,
							sampleRate: 48_000,
							channels: 2,
						},
						media: [],
						scenes: [],
					};
					const session = await tauri.invoke<SessionDescriptor>(
						"headless_open_session",
						{ options: { document } },
					);
					const snapshot = (
						window as HeadlessStateWindow
					).__rimecutDecodeHeadlessState<ProviderSetEvidence["snapshot"]>(
						"headless_snapshot",
						await tauri.invoke<unknown>("headless_snapshot", {
							sessionId: session.sessionId,
						}),
					);
					await tauri.invoke<void>("headless_dispose", {
						sessionId: session.sessionId,
					});
					const sessionsAfterDispose = await tauri.invoke<SessionDescriptor[]>(
						"headless_list_sessions",
					);
					done({
						nativeStatus,
						capabilities,
						session,
						snapshot,
						sessionsAfterDispose,
					});
				} catch (error) {
					done({
						error:
							error instanceof Error ? error.message : JSON.stringify(error),
					});
				}
			},
			nativePluginId,
			nativeProviderId,
			runtimeCapabilities,
		)) as ProviderSetProbeResult;

		if ("error" in evidence) throw new Error(evidence.error);
		expect(evidence.nativeStatus.loaded).toBe(true);
		expect(evidence.nativeStatus.error).toBeNull();
		for (const capability of runtimeCapabilities) {
			expect(
				evidence.capabilities.find((entry) => entry.capability === capability)
					?.providers,
			).toContain(nativeProviderId);
			expect(evidence.session.providers[capability]?.providerId).toBe(
				nativeProviderId,
			);
			expect(evidence.snapshot.providers[capability]?.providerId).toBe(
				nativeProviderId,
			);
		}
		expect(evidence.session.state).toBe("ready");
		expect(evidence.snapshot.projectId).toBe(evidence.session.projectId);
		expect(evidence.snapshot.revision).toEqual(evidence.session.revision);
		expect(evidence.sessionsAfterDispose).toEqual([]);

		const outputDirectory = resolve(
			process.env.RIMECUT_E2E_RESULTS || "./e2e-results",
		);
		mkdirSync(outputDirectory, { recursive: true });
		writeFileSync(
			join(outputDirectory, "provider-set-windows.json"),
			`${JSON.stringify(
				{
					schemaVersion: 1,
					capturedAt: new Date().toISOString(),
					platform: "tauri-windows",
					publicCommit,
					optionalCommit,
					nativePluginId,
					nativeProviderId,
					runtime: {
						userAgent: await browser.execute(() => navigator.userAgent),
						url: await browser.getUrl(),
					},
					...evidence,
				},
				null,
			)}\n`,
		);
	});
});
