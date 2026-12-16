import type {
	HeadlessEngine,
	ProjectDocument,
	ProviderSelection,
} from "@rimecut/api/headless";
import type { RimeCutPlatform } from "@rimecut/api";
import {
	normalizeProviderDocument,
	normalizeProviderId,
	normalizeProviderSelections,
} from "@rimecut/api/headless";
import { resolveTrackingProviderId } from "../../../web/src/lib/headless/tracking-provider-index";
import { projectDecodePreference } from "../../../web/src/lib/codecs/project-codec-policy";

export interface ProviderRuntimeLease {
	readonly engine: HeadlessEngine;
	dispose(): void | Promise<void>;
}

export type HeadlessCapability = Readonly<{
	readonly capability: string;
	readonly providers: readonly string[];
}>;

export function capabilitiesForWebCodec(
	capabilities: readonly HeadlessCapability[],
): readonly HeadlessCapability[] {
	return capabilities.filter(
		(entry) => entry.capability !== "host.render.native-surface/v1",
	);
}

/**
 * Bind the browser execution domain before opening; never mix opaque handles.
 *
 * The WebCodecs route seeds its codec/GPU pair only when the project has not
 * authored either lock. Saved native pins, their config and extension fields
 * reach the Session untouched so project precedence holds; the bind-time
 * codec sink remains the one authority that can change the executed backend
 * when the user selects it.
 */
export function createWebCodecRuntime(
	runtime: ProviderRuntimeLease,
): ProviderRuntimeLease {
	return {
		engine: {
			apiVersion: runtime.engine.apiVersion,
			listCapabilities: () => runtime.engine.listCapabilities(),
			listSessions: () => runtime.engine.listSessions(),
			openSession: (options) => {
				const document = normalizeProviderDocument(options.document);
				const codec = document.providers["runtime.media.codec/v1"];
				const gpu = document.providers["runtime.gpu.device/v1"];
				const webPair = {
					"runtime.media.codec/v1": {
						providerId: "org.rimecut.web-codec",
						capabilityVersion: "v1",
					},
					"runtime.gpu.device/v1": {
						providerId: "org.rimecut.web-gpu",
						capabilityVersion: "v1",
					},
				};
				// Never replace an authored half; only seed the untouched web
				// domain, including completing a half-authored web pair.
				const providers =
					!codec && !gpu
						? { ...document.providers, ...webPair }
						: codec?.providerId === "org.rimecut.web-codec" && !gpu
							? {
									...document.providers,
									"runtime.gpu.device/v1": webPair["runtime.gpu.device/v1"],
								}
							: gpu?.providerId === "org.rimecut.web-gpu" && !codec
								? {
										...document.providers,
										"runtime.media.codec/v1": webPair["runtime.media.codec/v1"],
									}
								: document.providers;
				return runtime.engine.openSession({
					...options,
					document: { ...document, providers },
					...(options.userProviders
						? {
								userProviders: normalizeProviderSelections(
									options.userProviders,
								),
							}
						: {}),
				});
			},
		},
		dispose: () => runtime.dispose(),
	};
}

export function enforceRuntimeCodecPair(
	document: ProjectDocument,
): ProjectDocument {
	if (
		!(document.media ?? []).some(
			(item) => item.metadata?.videoCodec === "prores",
		)
	) {
		return document;
	}
	const configured = [
		"org.rimecut.native-apple",
		"org.rimecut.native-windows",
		"org.rimecut.native-android",
	].includes(document.providers["runtime.media.codec/v1"]?.providerId ?? "")
		? "native"
		: "web";
	const platformName = document.metadata.host.platform;
	const platforms: readonly RimeCutPlatform[] = [
		"web",
		"macos",
		"windows",
		"linux",
		"ios",
		"android",
	];
	const platform: RimeCutPlatform =
		platforms.find((value) => value === platformName) ?? "web";
	const preference = projectDecodePreference({
		platform,
		media: document.media ?? [],
		configured,
	});
	const nativeId =
		platform === "macos" || platform === "ios"
			? "org.rimecut.native-apple"
			: platform === "windows"
				? "org.rimecut.native-windows"
				: platform === "android"
					? "org.rimecut.native-android"
					: "org.rimecut.web-codec";
	const webPair = {
		"runtime.media.codec/v1": {
			providerId: "org.rimecut.web-codec",
			capabilityVersion: "v1",
		},
		"runtime.gpu.device/v1": {
			providerId: "org.rimecut.web-gpu",
			capabilityVersion: "v1",
		},
	};
	const nativePair = {
		"runtime.media.codec/v1": { providerId: nativeId, capabilityVersion: "v1" },
		"runtime.gpu.device/v1": { providerId: nativeId, capabilityVersion: "v1" },
	};
	return {
		...document,
		providers: {
			...document.providers,
			...(preference === "native" ? nativePair : webPair),
		},
	};
}

/**
 * Computation providers the document will need AFTER open: tracking runs on
 * the worker side, and its provider is only selected at configureTracking
 * time. Scan persisted elements so preflight checks their deferred needs.
 * A Tauri Worker bridge advertises its actual factories as part of the combined
 * engine; only genuinely unavailable providers require the complete Public
 * runtime fallback (AGENTS.md §5.3: atomic compatible provider sets).
 */
function parseTrackingTargets(value: unknown): number {
	if (typeof value !== "string" || value.length === 0) return 0;
	try {
		const parsed: unknown = JSON.parse(value);
		return Array.isArray(parsed) ? parsed.length : 0;
	} catch {
		return 0;
	}
}

function computeDeferredComputationProviders(
	document: Parameters<HeadlessEngine["openSession"]>[0]["document"],
): Record<string, { providerId: string; capabilityVersion: string }> {
	const needed: Record<
		string,
		{ providerId: string; capabilityVersion: string }
	> = {};
	for (const scene of document.scenes) {
		const payload = scene.payload as
			| {
					tracks?: {
						main?: { elements?: Record<string, unknown>[] };
						overlay?: { elements?: Record<string, unknown>[] }[];
						audio?: { elements?: Record<string, unknown>[] }[];
					};
			  }
			| undefined;
		const tracks = [
			...(payload?.tracks?.overlay ?? []),
			...(Array.isArray(payload?.tracks?.main)
				? payload.tracks.main
				: [payload?.tracks?.main].filter(Boolean)),
			...(payload?.tracks?.audio ?? []),
		];
		for (const track of tracks) {
			for (const element of track.elements ?? []) {
				const params = (element as { params?: Record<string, unknown> })
					?.params;
				const model = params?.["tracking.model"];
				// Route ONLY when tracking will actually RUN: a non-LK model with
				// live targets (markers or regions). A stale model param with no
				// targets never configures tracking (the UI effect gates on
				// targets.length > 0), so routing on the model alone needlessly
				// sends provider-less projects to the public runtime and swaps
				// their whole render path (observed 60->45fps on a project with a
				// leftover model param and no active tracking).
				if (typeof model !== "string" || model === "lk") continue;
				const markers = parseTrackingTargets(params?.["tracking.markersList"]);
				const regions = parseTrackingTargets(params?.["tracking.regionsList"]);
				if (markers + regions === 0) continue;
				// Resolve the algorithm's owning provider, not a vendor allowlist.
				// The combined engine can host it through a Worker lease bridge;
				// preflight falls back only when that provider is unavailable.
				const providerId = resolveTrackingProviderId(model);
				if (providerId) {
					needed["compute.tracking.track/v1"] = {
						providerId: normalizeProviderId(providerId),
						capabilityVersion: "v1",
					};
				}
			}
		}
	}
	return needed;
}

/** Select one complete runtime before opening a project, never after an edit fails. */
export function createProviderAwareRuntime(
	native: ProviderRuntimeLease,
	createPublic: () => Promise<ProviderRuntimeLease>,
): ProviderRuntimeLease & { dispose(): Promise<void> } {
	let publicRuntime: Promise<ProviderRuntimeLease> | null = null;
	let disposed = false;
	let disposal: Promise<void> | null = null;
	const selectedPublic: ProviderRuntimeLease[] = [];
	const engine: HeadlessEngine = {
		apiVersion: native.engine.apiVersion,
		listCapabilities: () => native.engine.listCapabilities(),
		listSessions: () => [
			...native.engine.listSessions(),
			...selectedPublic.flatMap((runtime) => runtime.engine.listSessions()),
		],
		async openSession(options) {
			if (disposed)
				throw { code: "host-disposed", message: "runtime has closed" };
			const sourceDocument = normalizeProviderDocument(options.document);
			const document = normalizeProviderDocument(
				enforceRuntimeCodecPair(sourceDocument),
			);
			const userProviders = options.userProviders
				? normalizeProviderSelections(options.userProviders)
				: undefined;
			const normalized = { ...options, document, userProviders };
			const capabilities = native.engine.listCapabilities();
			// Match Engine precedence: project pins win over user-level
			// preferences, and deferred Worker needs only fill gaps.
			const requested: Record<string, ProviderSelection> = {
				...document.providers,
			};
			for (const [capability, selection] of Object.entries(
				userProviders ?? {},
			)) {
				if (!(capability in requested)) requested[capability] = selection;
			}
			for (const [capability, selection] of Object.entries(
				computeDeferredComputationProviders(document),
			)) {
				if (!(capability in requested)) requested[capability] = selection;
			}
			const unavailable = Object.entries(requested).filter(
				([capability, selection]) =>
					!capabilities.some(
						(entry) =>
							entry.capability === capability &&
							entry.providers.includes(selection.providerId),
					),
			);
			if (unavailable.length === 0)
				return native.engine.openSession(normalized);
			// The selected host (including its Worker bridge, if configured)
			// cannot satisfy this set. Preserve authored selections in fallback.
			console.warn(
				"[headless-runtime] selecting complete public fallback",
				unavailable.map(([capability]) => capability),
			);
			publicRuntime ??= createPublic().then((runtime) => {
				selectedPublic.push(runtime);
				return runtime;
			});
			const runtime = await publicRuntime;
			if (disposed)
				throw {
					code: "host-disposed",
					message: "runtime closed while selecting providers",
				};
			return runtime.engine.openSession(normalized);
		},
	};
	return {
		engine,
		dispose() {
			if (disposal) return disposal;
			disposed = true;
			disposal = (async () => {
				const leases = [native];
				if (publicRuntime) {
					try {
						leases.push(await publicRuntime);
					} catch {
						/* The acquisition caller retains the selection error. */
					}
				}
				const settled = await Promise.allSettled(
					leases.map((lease) => lease.dispose()),
				);
				const errors = settled.flatMap((result) =>
					result.status === "rejected" ? [result.reason] : [],
				);
				if (errors.length)
					throw new AggregateError(errors, "headless runtime disposal failed");
			})();
			return disposal;
		},
	};
}
