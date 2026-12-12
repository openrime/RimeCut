import type {
	AssetThumbnailFrame,
	AssetThumbnailSampler,
	RimeCutFeatureModule,
} from "@rimecut/api";
import panoramaWorkerFeature, {
	setStitchProviderEntries,
} from "@rimecut/plugin-panorama/runtime";
import { PLUGIN_CANDIDATES } from "rimecut-plugin-candidates";
import { InjectionDispatcher } from "@/lib/plugins/dispatcher";
import { buildDefaultVideoSampler } from "@/services/thumbnail-cache/default-video-sampler";
import { createWorkerThumbnailSamplerContext } from "@/services/thumbnail-cache/sampler-context";
import type { WorkerThumbnailContextOptions } from "@/services/thumbnail-cache/sampler-context";
import type {
	ThumbnailWorkerEvent,
	ThumbnailWorkerRequest,
} from "@/services/thumbnail-cache/worker-protocol";
import {
	boundThumbnailPlan,
	missingThumbnailIndices,
} from "@/services/thumbnail-cache/worker-protocol";
import type { WorkerPanoramaProviders } from "./worker-panorama-provider";

export interface WorkerThumbnailStreamOptions
	extends WorkerThumbnailContextOptions {
	readonly providers?: WorkerPanoramaProviders;
}

async function getSamplerRegistry(
	checkpoint: () => Promise<void>,
): Promise<InjectionDispatcher> {
	const dispatcher = new InjectionDispatcher();
	const registered = new Set<string>();
	const register = (module: RimeCutFeatureModule) => {
		if (registered.has(module.id)) return;
		registered.add(module.id);
		for (const handler of module.getHandlers()) {
			if (handler.point === "timeline.thumbnailSampler")
				dispatcher.register(handler);
		}
	};
	for (const candidate of PLUGIN_CANDIDATES) {
		if (!candidate.loadWorker) continue;
		await checkpoint();
		try {
			// Runtime-registry plugin loading must not import React feature entries.
			register(await candidate.loadWorker());
		} catch (error) {
			console.warn(
				`[thumbnail-cache] Worker facet "${candidate.manifest.id}" unavailable:`,
				error,
			);
		}
	}
	// The public framework remains usable when every optional plugin is off.
	register(panoramaWorkerFeature);
	return dispatcher;
}

/** Pixels are produced only here; each yielded bitmap transfers to the controller. */
export async function* createWorkerThumbnailStream(
	request: ThumbnailWorkerRequest,
	options: WorkerThumbnailStreamOptions,
): AsyncIterable<ThumbnailWorkerEvent> {
	if (!options.namespace)
		throw new Error("[thumbnail-cache] an independent namespace is required");
	if (
		!Number.isFinite(request.targetFrameCount) ||
		request.targetFrameCount < 1
	) {
		throw new Error(
			"[thumbnail-cache] target frame count must be positive and finite",
		);
	}
	// Validate output height before any decoder/GPU allocation.
	boundThumbnailPlan(
		{
			frameCount: 1,
			frameWidthPx: 1,
			frameAspectRatio: 1,
			sourceDurationSec: 0,
		},
		request.frameHeight,
	);
	const owner = createWorkerThumbnailSamplerContext({
		...options,
		nativeSource: request.nativeSource ?? request.asset.source,
	});
	const context = owner.context;
	let iterator: AsyncIterator<AssetThumbnailFrame> | undefined;
	let canvas: OffscreenCanvas | undefined;
	let releaseOutput: (() => void) | undefined;
	try {
		await context.yieldToPreview?.();
		const registry = await getSamplerRegistry(async () => {
			await context.yieldToPreview?.();
		});
		await context.yieldToPreview?.();
		if (options.providers) {
			await options.providers.initializeRuntimes();
			await context.yieldToPreview?.();
			setStitchProviderEntries([
				...new Map(
					[...options.providers.modes.values()].map((entry) => [
						entry.provider.id,
						entry,
					]),
				).values(),
			]);
		}
		const asset = request.asset as unknown as Record<string, unknown>;
		const sampler: AssetThumbnailSampler =
			registry
				.dispatch("timeline.thumbnailSampler", { asset })
				.find((candidate) => candidate?.claims({ asset })) ??
			buildDefaultVideoSampler();
		const planContext = {
			asset,
			source: request.asset.source,
			targetFrameCount: request.targetFrameCount,
			frameHeight: request.frameHeight,
			context,
			signal: options.signal,
		};
		await context.yieldToPreview?.();
		const plan = boundThumbnailPlan(
			await sampler.plan(planContext),
			request.frameHeight,
		);
		await context.yieldToPreview?.();
		const missing = missingThumbnailIndices(request, plan);
		const remaining = new Set(
			missing ?? Array.from({ length: plan.frameCount }, (_, index) => index),
		);
		if (
			missing &&
			(remaining.size !== missing.length ||
				missing.some(
					(index) =>
						!Number.isInteger(index) || index < 0 || index >= plan.frameCount,
				))
		)
			throw new Error("[thumbnail-cache] invalid resume indices");
		yield { type: "plan", plan };
		if (remaining.size === 0) {
			yield { type: "complete" };
			return;
		}
		// Worker canvas, transferred bitmap and the consumer's poster canvas.
		releaseOutput = context.reservePixelBytes?.(
			3 * plan.frameWidthPx * request.frameHeight * 4,
		);
		canvas = new OffscreenCanvas(plan.frameWidthPx, request.frameHeight);
		const drawCtx = canvas.getContext("2d");
		if (!drawCtx)
			throw new Error("[thumbnail-cache] Worker 2D canvas is unavailable");
		iterator = sampler
			.sample({ ...planContext, plan, sampleIndices: missing })
			[Symbol.asyncIterator]();
		const sampled = new Set<number>();
		while (remaining.size > 0) {
			await context.yieldToPreview?.();
			const next = await iterator.next();
			if (next.done) break;
			const frame = next.value;
			try {
				options.signal.throwIfAborted();
				if (
					!Number.isSafeInteger(frame.frameIndex) ||
					frame.frameIndex < 0 ||
					frame.frameIndex >= plan.frameCount ||
					sampled.has(frame.frameIndex)
				) {
					throw new Error(
						"[thumbnail-cache] sampler returned an invalid or repeated frame index",
					);
				}
				sampled.add(frame.frameIndex);
				// Older external samplers may still emit all indices.
				if (!remaining.delete(frame.frameIndex)) continue;
				drawCtx.clearRect(0, 0, canvas.width, canvas.height);
				frame.paint(drawCtx, 0, 0, canvas.width, canvas.height);
			} finally {
				frame.close?.();
			}
			const bitmap = canvas.transferToImageBitmap();
			if (options.signal.aborted) {
				bitmap.close();
				options.signal.throwIfAborted();
			}
			yield { type: "frame", frameIndex: frame.frameIndex, bitmap };
		}
		if (remaining.size > 0) {
			throw new Error(
				`[thumbnail-cache] incomplete source samples (${remaining.size} missing)`,
			);
		}
		await context.yieldToPreview?.();
	} finally {
		try {
			await iterator?.return?.();
		} finally {
			try {
				if (canvas) {
					canvas.width = 0;
					canvas.height = 0;
				}
				owner.dispose();
			} finally {
				releaseOutput?.();
			}
		}
	}
	options.signal.throwIfAborted();
	yield { type: "complete" };
}
