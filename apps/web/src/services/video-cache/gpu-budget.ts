/**
 * GPU memory budget detection for the video decode FIFO (P2.1).
 *
 * Probes the WebGPU adapter once to estimate available GPU memory and sets
 * the FIFO budget accordingly. Low-end integrated GPUs or systems with
 * limited RAM get 512 MiB; others get 1 GiB (the Phase 1 default).
 */

import { getCurrentPlatform } from "@/lib/plugins/platform";
import { webGpuAdapterOptions } from "@/lib/capability/webgpu-adapter-options";

/** 1 GiB — discrete GPUs or iGPUs with ample shared memory. */
const BUDGET_HIGH = 1024 * 1024 * 1024;

/** 512 MiB — low-end iGPUs or systems with ≤ 4 GB RAM. */
const BUDGET_LOW = 512 * 1024 * 1024;

let cachedBudget: number | null = null;

/**
 * Probe the WebGPU adapter to estimate an appropriate GPU memory budget for
 * the video decode FIFO. The result is cached — subsequent calls resolve
 * immediately.
 *
 * Must be awaited before the first PairedProducer is constructed so that
 * `getGpuMemoryBudget()` returns the probed value.
 */
export async function probeGpuMemoryBudget(): Promise<number> {
	if (cachedBudget !== null) return cachedBudget;

	try {
		if (typeof navigator === "undefined" || !("gpu" in navigator)) {
			cachedBudget = BUDGET_LOW;
			logBudget("no-webgpu", "", 0, 0);
			return cachedBudget;
		}

		const gpuNavigator = navigator as Navigator & { gpu: GPU };
		const adapter = await gpuNavigator.gpu.requestAdapter(
			webGpuAdapterOptions(getCurrentPlatform()),
		);
		if (!adapter) {
			cachedBudget = BUDGET_LOW;
			logBudget("no-adapter", "", 0, 0);
			return cachedBudget;
		}

		const maxBufferSize = adapter.limits.maxBufferSize;
		const vendor = (adapter.info?.vendor ?? "").toLowerCase();

		// navigator.deviceMemory: system RAM in GiB, privacy-capped at 8.
		// Absent in Firefox / Safari; default to 8 (assume adequate).
		const deviceMemoryGiB: number =
			(navigator as { deviceMemory?: number }).deviceMemory ?? 8;

		// Heuristic: classify as low-end when the GPU is likely to have
		// ≤ 2 GB usable VRAM for our FIFO.
		//
		// 1. System RAM ≤ 4 GiB: integrated GPUs share this pool, leaving
		//    ≤ 1.5 GB for GPU-side allocations. Even discrete GPUs on such
		//    systems are typically low-end (2 GB VRAM cards).
		//
		// 2. Intel iGPU (most Intel GPUs are integrated) with maxBufferSize
		//    at the WebGPU floor (256 MiB) and system RAM ≤ 8 GiB: shared
		//    VRAM is likely 2-4 GB, and our 1 GiB budget + staging (up to
		//    1.5×) would consume a large fraction.
		const isLowRam = deviceMemoryGiB <= 4;
		const isIntel = vendor.includes("intel");
		const isMinBuffer = maxBufferSize <= 256 * 1024 * 1024;

		if (isLowRam || (isIntel && isMinBuffer && deviceMemoryGiB <= 8)) {
			cachedBudget = BUDGET_LOW;
		} else {
			cachedBudget = BUDGET_HIGH;
		}

		logBudget(
			cachedBudget === BUDGET_LOW ? "low" : "high",
			vendor,
			maxBufferSize,
			deviceMemoryGiB,
		);
		return cachedBudget;
	} catch {
		cachedBudget = BUDGET_HIGH;
		return cachedBudget;
	}
}

/**
 * Synchronous read of the cached GPU memory budget (bytes).
 * Returns the probed value if `probeGpuMemoryBudget()` has completed,
 * otherwise falls back to 1 GiB (existing Phase 1 behaviour).
 */
export function getGpuMemoryBudget(): number {
	return cachedBudget ?? BUDGET_HIGH;
}

// ── Live pipeline accounting (global VRAM fairness) ─────────────────────
//
// computeFifoCap historically gave EVERY PairedProducer the full budget:
// a template scene placing the same 2340x1080 asset as three clip
// instances created three pipelines x fifoCap=246 frames = ~3.2 GiB of
// resident NV12 frames, OOM-killing the WebGPU adapter (subsequent
// createBuffer(48) failures, wasm panic). The budget is a device-global
// constraint, so decode FIFOs must share it.

interface RegisteredPipeline {
	bytesPerFrame: number;
}

const livePipelines = new Map<string, RegisteredPipeline>();
const budgetListeners = new Set<() => void>();

/**
 * Register a live decode pipeline's per-frame cost (NV12 + driver padding,
 * single-track frame or dual-track pair). Returns its fair FIFO frame cap:
 * the global budget divided by the number of live pipelines with the same
 * or larger per-frame cost class. Callers must call unregisterPipeline on
 * dispose; remaining pipelines are notified to shrink via
 * onPipelineBudgetChange.
 */
export function registerPipeline(id: string, bytesPerFrame: number): number {
	if (livePipelines.has(id)) return fairFrameCapFor(id);
	livePipelines.set(id, { bytesPerFrame });
	const cap = fairFrameCapFor(id);
	notifyBudgetChange();
	return cap;
}

/** Remove a disposed pipeline and notify survivors to recompute caps. */
export function unregisterPipeline(id: string): void {
	if (!livePipelines.delete(id)) return;
	notifyBudgetChange();
}

/**
 * Read the current fair FIFO frame cap for a registered pipeline without
 * mutating the registry (used by shrink listeners on existing producers).
 */
export function pipelineShareFor(id: string): number {
	return fairFrameCapFor(id);
}

/** Subscribe to cap-affecting changes (pipeline attach/detach). */
export function onPipelineBudgetChange(cb: () => void): () => void {
	budgetListeners.add(cb);
	return () => budgetListeners.delete(cb);
}

function fairFrameCapFor(id: string): number {
	const budget = getGpuMemoryBudget();
	const self = livePipelines.get(id);
	if (!self) return FIFO_CAP_FLOOR;
	// Sum of per-frame costs across live pipelines; each pipeline's fair
	// share is budget * (its cost / total cost) / its cost = budget / total.
	// This yields equal byte shares regardless of resolution differences.
	let totalCost = 0;
	for (const p of livePipelines.values()) totalCost += p.bytesPerFrame;
	if (totalCost === 0) return FIFO_CAP_FLOOR;
	const shareBytes = budget * (self.bytesPerFrame / totalCost);
	return Math.max(FIFO_CAP_FLOOR, Math.floor(shareBytes / self.bytesPerFrame));
}

/** Minimum FIFO frames per pipeline — keeps decode alive even when many
 * pipelines crowd the budget (floor trades bounded VRAM overshoot for
 * function). */
const FIFO_CAP_FLOOR = 12;

function notifyBudgetChange(): void {
	for (const cb of budgetListeners) cb();
}

function logBudget(
	tier: string,
	vendor: string,
	maxBufferSize: number,
	ramGiB: number,
): void {
	const mib = (cachedBudget ?? 0) / (1024 * 1024);
	console.log(
		`[gpu-budget] ${mib.toFixed(0)} MiB (tier=${tier}` +
			`${vendor ? `, vendor=${vendor}` : ""}` +
			`${maxBufferSize ? `, maxBuffer=${(maxBufferSize / (1024 * 1024)).toFixed(0)} MiB` : ""}` +
			`${ramGiB ? `, ram=${ramGiB} GiB` : ""})`,
	);
}
