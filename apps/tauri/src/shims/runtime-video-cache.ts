import {
	CodecBackendFailure,
	type CodecVideoCacheService,
} from "@rimecut/api/plugin";
import { featureRegistry } from "@/lib/plugins/registry";
import { videoCache as webVideoCache } from "../../../web/src/services/video-cache/service";
import type { VideoCacheSource } from "../../../web/src/services/video-cache/service";

const MIRRORED_METHOD_NAMES = [
	"clearAll",
	"clearVideo",
	"cancelPendingSeeks",
	"setPlaybackActive",
	"setScrubbing",
	"subscribe",
	"releaseSourceOwner",
] as const;
const MIRRORED_METHODS = new Set<PropertyKey>(MIRRORED_METHOD_NAMES);

const TERMINAL_READ_METHODS = new Set<PropertyKey>([
	"getCurrentFrame",
	"getHeldFrameSourceSeconds",
	"getNativePreviewClock",
	"hasPendingSeek",
	"hasSecondaryTrack",
]);

type RoutedVideoCache = typeof webVideoCache | CodecVideoCacheService;

const EMPTY_SOURCE: VideoCacheSource = {
	getTimelineVideos: () => [],
	subscribe: () => () => {},
};

let attachedSource: VideoCacheSource | null = null;
let activeCache: RoutedVideoCache | null = null;
let routerSubscribed = false;

function registeredCaches(): RoutedVideoCache[] {
	const unique = new Set<RoutedVideoCache>([webVideoCache]);
	for (const backend of featureRegistry.getCodecBackendRouter().list()) {
		if (backend.services?.videoCache) {
			unique.add(backend.services.videoCache);
		}
	}
	return [...unique];
}

function resolveCacheForBackendId(
	backendId: string | null,
): RoutedVideoCache | null {
	if (!backendId) return null;
	if (backendId === "web") return webVideoCache;
	const backend = featureRegistry.getCodecBackendRouter().get(backendId);
	if (!backend) return null;
	return backend.services?.videoCache ?? webVideoCache;
}

function attachSource(source: VideoCacheSource): void {
	attachedSource = source;
	if (!routerSubscribed) {
		featureRegistry
			.getCodecBackendRouter()
			.subscribe(() => syncSelectedCache(false));
		routerSubscribed = true;
	}
	syncSelectedCache(true);
}

function syncSelectedCache(force: boolean): void {
	const state = featureRegistry.getCodecBackendRouter().getSnapshot().decode;
	if (!force && state.selected === null && state.terminalError && activeCache)
		return;
	const next = resolveCacheForBackendId(state.selected);
	if (!force && next === activeCache) return;
	if (activeCache && activeCache !== next) {
		activeCache.attach(EMPTY_SOURCE);
		activeCache.clearAll();
	}
	activeCache = next;
	if (activeCache && attachedSource) activeCache.attach(attachedSource);
}

function selectedCache(allowTerminalFrame = false): RoutedVideoCache {
	const state = featureRegistry.getCodecBackendRouter().getSnapshot().decode;
	const resolved = resolveCacheForBackendId(state.selected);
	if (resolved) return resolved;
	if (allowTerminalFrame && state.terminalError && activeCache)
		return activeCache;
	throw new CodecBackendFailure(
		state.terminalError ?? {
			code: "runtime-initialization-failed",
			recoverable: false,
			platformDetail: "No decode backend is selected",
		},
	);
}

/**
 * Dynamic provider-routed video-cache facade for Tauri.
 *
 * Routes decode reads to the `CodecVideoCacheService` owned by the currently
 * selected `runtime.media.codec/v1` provider (defaulting to `webVideoCache`
 * for the Public WebCodecs baseline) without importing any concrete native
 * codec implementation.
 */
export const videoCache = new Proxy(webVideoCache, {
	get(_webTarget, property) {
		if (property === "setDecodeBackendEpoch") {
			return (epoch: number) => {
				for (const cache of registeredCaches()) {
					const setter = Reflect.get(cache, "setDecodeBackendEpoch");
					if (typeof setter === "function") {
						Reflect.apply(setter, cache, [epoch]);
					}
				}
			};
		}
		if (property === "attach") return attachSource;
		if (MIRRORED_METHODS.has(property)) {
			return (...args: unknown[]) => {
				const caches = registeredCaches();
				if (property === "subscribe") {
					const unsubscribers = caches.flatMap((cache) => {
						const fn = Reflect.get(cache, property);
						return typeof fn === "function"
							? [Reflect.apply(fn, cache, args) as () => void]
							: [];
					});
					return () => {
						for (const unsub of unsubscribers) unsub();
					};
				}
				if (property === "releaseSourceOwner") {
					return Promise.allSettled(
						caches.map((cache) =>
							Promise.resolve().then(() => {
								const fn = Reflect.get(cache, property);
								if (typeof fn === "function") {
									return Reflect.apply(fn, cache, args);
								}
							}),
						),
					).then((results) => {
						for (const result of results) {
							if (result.status === "rejected") throw result.reason;
						}
					});
				}
				let lastResult: unknown;
				for (const cache of caches) {
					const fn = Reflect.get(cache, property);
					if (typeof fn === "function") {
						lastResult = Reflect.apply(fn, cache, args);
					}
				}
				return lastResult;
			};
		}

		const target = selectedCache(TERMINAL_READ_METHODS.has(property));
		const value = Reflect.get(target, property);
		if (typeof value !== "function") return value;
		const bound = value.bind(target);
		return (...args: unknown[]) => {
			try {
				const result = Reflect.apply(bound, target, args) as unknown;
				if (result instanceof Promise) {
					return result.catch(async (error) => {
						await featureRegistry.reportCodecFailure("decode", error);
						throw error;
					});
				}
				return result;
			} catch (error) {
				void featureRegistry.reportCodecFailure("decode", error);
				throw error;
			}
		};
	},
});

export {
	VideoCache,
	decodeBackendForCodecProvider,
	registerCodecProviderPluginId,
	resolveNativePluginIdForCodecProvider,
	setVideoCacheDecodeBackend,
	syncVideoCacheDecodeProvider,
	videoCacheNativePluginId,
} from "../../../web/src/services/video-cache/service";
export type {
	NativePreviewClock,
	SeekDurationStats,
	SyncedRearFrame,
	VideoCacheSource,
	VideoCacheStats,
	WrappedVideoFrame,
} from "../../../web/src/services/video-cache/service";
