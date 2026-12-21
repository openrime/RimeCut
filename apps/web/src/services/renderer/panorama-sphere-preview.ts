import type { CompositorService } from "@rimecut/api";
import {
	buildPanoramaSphereFrame,
	type PanoramaSphereTarget,
	type PreparedPanoramaSphere,
} from "./panorama-sphere-frame";

type SphereCompositor = CompositorService & {
	releaseProgramResources?(namespace: string): void | Promise<void>;
};

type SphereView = { width: number; height: number };

const PLAYBACK_CAPTURE_INTERVAL_MS = 1000 / 15;

export type PanoramaSphereRequest = PanoramaSphereTarget & SphereView;
export type PanoramaSphereResult<
	Bitmap extends CanvasImageSource = CanvasImageSource,
> = {
	bitmap: Bitmap;
	fov: number;
};

export function closePanoramaSphereBitmap(
	bitmap: CanvasImageSource | null | undefined,
): void {
	if (bitmap && "close" in bitmap && typeof bitmap.close === "function")
		bitmap.close();
}

/** The visible sphere overlay is the only producer of preview demand. */
export class PanoramaSpherePreview {
	private serial = 0;
	private lastCaptureAt = Number.NEGATIVE_INFINITY;
	private consumer?: {
		target: Omit<PanoramaSphereTarget, "namespace">;
		view: () => SphereView | null;
		present: (result: PanoramaSphereResult | null) => void;
		namespace?: string;
	};
	private owner?: { key: object; release: () => void };

	register(
		target: Omit<PanoramaSphereTarget, "namespace">,
		view: () => SphereView | null,
		present: (result: PanoramaSphereResult | null) => void,
	): () => void {
		this.reset();
		const consumer = { target, view, present };
		this.consumer = consumer;
		return () => {
			if (this.consumer !== consumer) return;
			this.reset();
			this.consumer = undefined;
		};
	}

	getRequest(): PanoramaSphereRequest | null {
		const consumer = this.consumer;
		if (!consumer) return null;
		const view = consumer.view();
		if (!view) {
			this.reset();
			return null;
		}
		consumer.namespace ??= `sphere-inspector:${++this.serial}:`;
		return { ...consumer.target, namespace: consumer.namespace, ...view };
	}

	takeRequest(
		playing: boolean,
		now = performance.now(),
	): PanoramaSphereRequest | null {
		const request = this.getRequest();
		if (
			!request ||
			(playing && now - this.lastCaptureAt < PLAYBACK_CAPTURE_INTERVAL_MS)
		)
			return null;
		this.lastCaptureAt = now;
		return request;
	}

	requestRefresh(): void {
		this.lastCaptureAt = Number.NEGATIVE_INFINITY;
	}

	bindOwner(key: object, release: () => void): void {
		if (this.owner?.key === key) return;
		this.releaseOwner();
		this.owner = { key, release };
	}

	private releaseOwner(): void {
		this.owner?.release();
		this.owner = undefined;
	}

	reset(): void {
		this.requestRefresh();
		if (this.consumer) this.consumer.namespace = undefined;
		this.releaseOwner();
	}

	present(
		request: PanoramaSphereRequest,
		result: PanoramaSphereResult | null | undefined,
	): void {
		if (result === undefined) return;
		try {
			const current = this.getRequest();
			if (
				current?.namespace === request.namespace &&
				current.width === request.width &&
				current.height === request.height
			)
				this.consumer?.present(result);
		} catch (error) {
			console.warn("[panorama-sphere] Presentation failed", error);
		} finally {
			closePanoramaSphereBitmap(result?.bitmap);
		}
	}
}

/** Runs inside the compositor owner, borrowing the already uploaded preview textures. */
export class PanoramaSphereCapture {
	private current?: {
		provider: SphereCompositor;
		namespace: string;
		source?: PreparedPanoramaSphere;
		lastFrame?: string;
		pending?: Promise<CanvasImageSource | null>;
	};

	owns(provider: CompositorService, namespace: string): boolean {
		return (
			this.current?.provider === provider &&
			this.current.namespace === namespace
		);
	}

	reusePreparedSourceTap(
		provider: CompositorService,
		source: PreparedPanoramaSphere | undefined,
	): void {
		const previous = this.current?.source;
		if (
			!source?.privateTapPass ||
			this.current?.provider !== provider ||
			previous?.sourceTap !== source.sourceTap ||
			previous?.sourceKey !== source.sourceKey
		)
			return;
		// The last presented preview already copied this source into our tap.
		delete source.privateTapPass.captureId;
		delete source.privateTapPass.namespace;
	}

	async draw(
		provider: SphereCompositor,
		request: PanoramaSphereRequest,
		source?: PreparedPanoramaSphere | null,
	): Promise<PanoramaSphereResult | null | undefined> {
		if (
			this.current?.namespace !== request.namespace ||
			this.current.provider !== provider
		) {
			void this.release();
			this.current = { namespace: request.namespace, provider };
		}
		const current = this.current;
		if (current.pending) return undefined;
		if (source !== undefined) current.source = source ?? undefined;
		if (!current.source) {
			current.lastFrame = undefined;
			return null;
		}
		let fingerprint: string | undefined;
		try {
			const { frame, fov } = buildPanoramaSphereFrame({
				...current.source,
				...request,
			});
			const firstItem = frame.items[0];
			const globe = firstItem?.type === "layer" ? firstItem.globe : undefined;
			fingerprint = globe
				? JSON.stringify([
						frame.width,
						frame.height,
						globe.source.textureId,
						globe.sourceKey,
						globe.sourceTap,
						globe.observerQuaternion,
						globe.viewRotation,
						globe.fov,
						globe.distortion,
						globe.aspect,
						globe.avm,
						globe.avmEyeZ,
						globe.inspector?.fullCoverage,
					])
				: JSON.stringify(frame);
			if (fingerprint === current.lastFrame) return undefined;
			const { namespace, width, height } = request;
			const pending = provider.renderIndependentBitmap?.(frame, [], {
				namespace,
				width,
				height,
			});
			if (!pending) return null;
			current.pending = pending;
			const bitmap = await pending;
			if (current !== this.current) {
				closePanoramaSphereBitmap(bitmap);
				return undefined;
			}
			if (bitmap) current.lastFrame = fingerprint;
			return bitmap ? { bitmap, fov } : null;
		} catch (error) {
			console.warn("[panorama-sphere] Capture failed", error);
			current.lastFrame = fingerprint;
			return null;
		} finally {
			current.pending = undefined;
		}
	}

	async release(namespace?: string): Promise<void> {
		const current = this.current;
		if (!current || (namespace && current.namespace !== namespace)) return;
		this.current = undefined;
		try {
			await current.pending?.catch(() => undefined);
			current.provider.releaseIndependentNamespace?.(current.namespace);
			await current.provider.releaseProgramResources?.(current.namespace);
		} catch (error) {
			console.warn("[panorama-sphere] Capture cleanup failed", error);
		}
	}
}
