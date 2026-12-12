import { CodecBackendFailure } from "@rimecut/api/plugin";
import { featureRegistry } from "@/lib/plugins/registry";
import { videoCache as webVideoCache } from "../../../web/src/services/video-cache/service";
import type { VideoCacheSource } from "../../../web/src/services/video-cache/service";
import { videoCache as nativeVideoCache } from "./native-video-cache";

const MIRRORED_METHOD_NAMES = [
	"clearAll",
	"clearVideo",
	"cancelPendingSeeks",
	"setPlaybackActive",
	"setScrubbing",
	"subscribe",
	"releaseSourceOwner",
] as const;
type MirroredMethod = (typeof MIRRORED_METHOD_NAMES)[number];
type MirroredCache = Pick<typeof webVideoCache, MirroredMethod>;
const nativeMirroredCache: MirroredCache = nativeVideoCache;
const MIRRORED_METHODS = new Set<PropertyKey>(MIRRORED_METHOD_NAMES);

const TERMINAL_READ_METHODS = new Set<PropertyKey>([
	"getCurrentFrame",
	"getHeldFrameSourceSeconds",
	"getNativePreviewClock",
	"hasPendingSeek",
	"hasSecondaryTrack",
]);

type RoutedVideoCache = typeof webVideoCache | typeof nativeVideoCache;

const EMPTY_SOURCE: VideoCacheSource = {
	getTimelineVideos: () => [],
	subscribe: () => () => {},
};

let attachedSource: VideoCacheSource | null = null;
let activeCache: RoutedVideoCache | null = null;
let routerSubscribed = false;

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
	const next =
		state.selected === "native"
			? nativeVideoCache
			: state.selected === "web"
				? webVideoCache
				: null;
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
	if (state.selected === "native") {
		return nativeVideoCache;
	}
	if (allowTerminalFrame && state.terminalError && activeCache)
		return activeCache;
	if (state.selected === "web") return webVideoCache;
	throw new CodecBackendFailure(
		state.terminalError ?? {
			code: "runtime-initialization-failed",
			recoverable: false,
			platformDetail: "No decode backend is selected",
		},
	);
}

/**
 * Stable video-cache identity for Tauri. Session reads route to the explicitly
 * selected decoder; a backend switch detaches and clears the previous cache
 * before attaching the new one to the same timeline source.
 */
export const videoCache = new Proxy(webVideoCache, {
	get(webTarget, property) {
		if (property === "setDecodeBackendEpoch") {
			return (epoch: number) => {
				webVideoCache.setDecodeBackendEpoch(epoch);
				const nativeSetter = Reflect.get(
					nativeVideoCache,
					"setDecodeBackendEpoch",
				);
				if (typeof nativeSetter === "function") {
					Reflect.apply(nativeSetter, nativeVideoCache, [epoch]);
				}
			};
		}
		if (property === "attach") return attachSource;
		if (MIRRORED_METHODS.has(property)) {
			return (...args: unknown[]) => {
				const webMethod = Reflect.get(webTarget, property);
				const nativeMethod = Reflect.get(nativeMirroredCache, property);
				if (property === "subscribe") {
					const unsubscribeWeb = Reflect.apply(
						webMethod,
						webTarget,
						args,
					) as () => void;
					const unsubscribeNative = Reflect.apply(
						nativeMethod,
						nativeVideoCache,
						args,
					) as () => void;
					return () => {
						unsubscribeWeb();
						unsubscribeNative();
					};
				}
				if (property === "releaseSourceOwner") {
					// Surface teardown awaits this before deleting its GPU
					// namespaces, and both backends may hold sessions for the owner.
					return Promise.allSettled([
						Promise.resolve().then(() =>
							Reflect.apply(webMethod, webTarget, args),
						),
						Promise.resolve().then(() =>
							Reflect.apply(nativeMethod, nativeVideoCache, args),
						),
					]).then((results) => {
						for (const result of results) {
							if (result.status === "rejected") throw result.reason;
						}
					});
				}
				Reflect.apply(webMethod, webTarget, args);
				return Reflect.apply(nativeMethod, nativeVideoCache, args);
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

export type {
	NativePreviewClock,
	SeekDurationStats,
	SyncedRearFrame,
	VideoCacheSource,
	VideoCacheStats,
	WrappedVideoFrame,
} from "../../../web/src/services/video-cache/service";
