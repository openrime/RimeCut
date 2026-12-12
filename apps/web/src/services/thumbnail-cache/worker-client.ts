import type { HeadlessSession } from "@rimecut/api/headless";
import type { WorkerSurfaceSession } from "@/lib/headless/worker-adapter";
import { mediaInputSourceAdapter } from "@/lib/media/input-source";
import { decodeBackendForCodecProvider } from "@/services/video-cache/decode-backend";
import type {
	ThumbnailWorkerEvent,
	ThumbnailWorkerRequest,
} from "./worker-protocol";

let session: WorkerSurfaceSession | null = null;
let generation = 0;
let unsubscribe: (() => void) | null = null;
const listeners = new Set<(preserveAtlas: boolean) => void>();

export function getThumbnailWorkerGeneration(): number {
	return generation;
}

export function subscribeThumbnailWorkerLifecycle(
	listener: (preserveAtlas: boolean) => void,
): () => void {
	listeners.add(listener);
	return () => listeners.delete(listener);
}

function invalidate(preserveAtlas = false): void {
	generation += 1;
	for (const listener of [...listeners]) listener(preserveAtlas);
}

/** Bound by the shared editor, not by provider import order. */
export function bindThumbnailWorkerSession(next: HeadlessSession | null): void {
	if (session === next) return;
	unsubscribe?.();
	unsubscribe = null;
	session =
		next && "startThumbnailStream" in next
			? (next as WorkerSurfaceSession)
			: null;
	if (session) {
		const subscription = session.subscribe((event) => {
			if (event.type === "provider-changed") invalidate();
			if (
				event.type === "error" ||
				(event.type === "state-changed" &&
					(event.next === "disposed" || event.next === "disposing"))
			) {
				session = null;
				invalidate();
			}
		});
		const lifecycle = session.subscribeThumbnailLifecycle(invalidate);
		unsubscribe = () => {
			subscription.unsubscribe();
			lifecycle();
		};
	}
	invalidate();
}

export async function* streamAssetThumbnails({
	signal,
	...request
}: ThumbnailWorkerRequest & {
	signal: AbortSignal;
}): AsyncIterable<ThumbnailWorkerEvent> {
	signal.throwIfAborted();
	const owner = session;
	if (!owner)
		throw new Error(
			"Thumbnail production requires an active render Worker session",
		);
	let nativeSource = request.asset.source;
	let releaseNativeSource: (() => Promise<void>) | undefined;
	try {
		if (
			nativeSource.kind === "file" &&
			decodeBackendForCodecProvider(
				owner.describe().providers["runtime.media.codec/v1"]?.providerId,
			) === "native"
		) {
			if (!mediaInputSourceAdapter.prepareNativeSource)
				throw new Error("Native thumbnail sampling requires host file staging");
			const hostId = `host:${crypto.randomUUID()}`;
			try {
				const prepared = await mediaInputSourceAdapter.prepareNativeSource(
					nativeSource.file,
					signal,
					() => owner.waitForThumbnailIdle(signal, request.asset.id, hostId),
				);
				nativeSource = prepared.source;
				releaseNativeSource = prepared.release;
			} finally {
				await owner.releaseThumbnailIdle(hostId);
			}
		}
		let source = request.asset.source;
		if (
			(source.kind === "native-path" || source.kind === "app-container-path") &&
			mediaInputSourceAdapter.prepareWorkerSource
		) {
			source = {
				...source,
				path: await mediaInputSourceAdapter.prepareWorkerSource(source.path),
			};
		}
		const {
			url: _url,
			thumbnailUrl: _thumbnailUrl,
			...metadata
		} = request.asset;
		while (session === owner) {
			signal.throwIfAborted();
			const currentGeneration = generation;
			const jobId = await owner.startThumbnailStream({
				...request,
				nativeSource,
				asset: { ...metadata, source },
			});
			let cancellation: Promise<void> | undefined;
			let deliveredFrame = false;
			const cancel = () => {
				cancellation ??= owner.cancelThumbnailStream(jobId);
				void cancellation.catch(() => undefined);
			};
			signal.addEventListener("abort", cancel, { once: true });
			const stopListening = subscribeThumbnailWorkerLifecycle(() => {
				if (generation !== currentGeneration) cancel();
			});
			try {
				if (
					signal.aborted ||
					session !== owner ||
					generation !== currentGeneration
				)
					cancel();
				while (
					!signal.aborted &&
					session === owner &&
					generation === currentGeneration
				) {
					const event = await owner.nextThumbnailStream(jobId);
					if (
						signal.aborted ||
						session !== owner ||
						generation !== currentGeneration
					) {
						if (event.type === "frame") event.bitmap.close();
						break;
					}
					if (event.type === "frame") deliveredFrame = true;
					yield event;
					if (event.type === "complete") return;
				}
				signal.throwIfAborted();
				if (session !== owner || deliveredFrame)
					throw new Error("Thumbnail Worker session or providers changed");
			} catch (error) {
				// Surface replacement may cancel an unstarted poster during import.
				// Resume only an explicit live-generation transition, never decode errors.
				if (
					signal.aborted ||
					session !== owner ||
					currentGeneration === generation ||
					deliveredFrame
				)
					throw error;
			} finally {
				signal.removeEventListener("abort", cancel);
				stopListening();
				cancel();
				await cancellation;
			}
		}
		throw new Error("Thumbnail Worker session is no longer active");
	} finally {
		await releaseNativeSource?.();
	}
}
