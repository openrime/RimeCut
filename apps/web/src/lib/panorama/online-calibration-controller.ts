import type { OnlineCalibrationUiState } from "@rimecut/api";
import type {
	OnlineCalibrationAdapter,
	OnlinePanoramaCalibration,
	OnlineCalibrationRequest,
	OnlineCalibrationResult,
} from "@rimecut/panorama-contract";
import { isDualLensCalibration } from "@rimecut/panorama-contract";
import {
	acquireEditorOperationLock,
	isEditorOperationLocked,
} from "@/lib/editor-operation-lock";
import { isOnlineCalibrationDebugEnabled } from "./online-calibration-debug";

type Commit = (
	value: OnlinePanoramaCalibration | undefined,
	isCurrent: () => boolean,
) => Promise<void>;

function selectFields(
	value: unknown,
	keys: readonly string[],
): Record<string, unknown> {
	if (!value || typeof value !== "object") return {};
	const record = value as Record<string, unknown>;
	return Object.fromEntries(
		keys
			.filter((key) => record[key] !== undefined)
			.map((key) => [key, record[key]]),
	);
}

/** Keep the final metrics visible without dumping solver traces or input data. */
function logSolveResult(
	request: OnlineCalibrationRequest,
	result: OnlineCalibrationResult,
): void {
	const diagnostics = result.diagnostics;
	const summary = selectFields(diagnostics, [
		"acceptance",
		"acceptanceReason",
		"metricsSpace",
		"metricsStatisticsVersion",
		"metricsErpSize",
		"dyBelowMinus6AllowedCount",
		"validationFiltering",
		"validationPoints",
		"validationFrames",
		"trainingFrames",
		"trainingPoints",
		"frameCounts",
		"inliers",
		"inlierFraction",
		"ransacLongitudeCells",
		"trainingLongitudeCells",
		"validationLongitudeCells",
		"baselinePoleAngleDegrees",
		"baselineCenter",
		"productionPoseMismatchDegrees",
	]);
	for (const name of ["baseline", "candidate", "rawBaseline", "rawCandidate"]) {
		if (diagnostics?.[name] === undefined) continue;
		const metrics = selectFields(diagnostics[name], [
			"count",
			"bothInSeamCount",
			"bothInSeamRatio",
			"dyBelowMinus6Count",
			"dyBelowMinus6Ratio",
			"negativeDyRatio",
		]);
		const source = diagnostics[name] as Record<string, unknown>;
		for (const axis of ["dx", "dy", "signedDx", "signedDy"]) {
			metrics[axis] = selectFields(source?.[axis], [
				"count",
				"mean",
				"min",
				"max",
				"median",
				"p05",
				"p95",
				"over3Ratio",
				"over6Ratio",
				"over8Ratio",
			]);
		}
		summary[name] = metrics;
	}
	summary.solver = selectFields(diagnostics?.solver, [
		"rotationDeltaDegrees",
		"converged",
		"nearBoundary",
		"normalCondition",
		"normalEigenvalues",
		"stop",
		"initialCost",
		"finalCost",
		"boundaryTrials",
	]);
	console.info("[online-calibration] solve-result", {
		traceId: request.traceId,
		projectId: request.projectId,
		mediaId: request.mediaId,
		sourceTime: request.sourceTime,
		algorithmId: result.algorithmId,
		disposition: result.disposition ?? "accepted",
		diagnostics: structuredClone(summary),
	});
}

/** Owns task identity, cancellation and publication; algorithm/decoders are injected. */
export class OnlineCalibrationController {
	private active: AbortController | null = null;
	private releaseActiveLock: (() => void) | null = null;
	private state: OnlineCalibrationUiState = { status: "idle", progress: 0 };
	private listeners = new Set<() => void>();

	getState = (): OnlineCalibrationUiState => this.state;
	get isLocked(): boolean {
		return this.active !== null;
	}
	subscribe = (listener: () => void): (() => void) => {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	};
	private publish(state: OnlineCalibrationUiState): void {
		this.state = state;
		for (const listener of this.listeners) listener();
	}

	cancel(): void {
		const active = this.active;
		if (!active || active.signal.aborted) return;
		// Abort invalidates publication immediately; retain the lease until work drains.
		active.abort();
		this.publish({ ...this.state, status: "stopping" });
	}

	async run({
		request,
		adapter,
		commit,
		previous,
		isValid,
	}: {
		request: OnlineCalibrationRequest;
		adapter: OnlineCalibrationAdapter;
		commit: Commit;
		previous?: OnlinePanoramaCalibration;
		isValid: () => boolean;
	}): Promise<void> {
		if (this.isLocked || isEditorOperationLocked()) return;
		const started = performance.now();
		let solveMs: number | undefined;
		let applyMs: number | undefined;
		let outcome = "cancelled";
		const active = new AbortController();
		this.active = active;
		const releaseLock = acquireEditorOperationLock();
		this.releaseActiveLock = releaseLock;
		let publicationAttempted = false;
		const isCurrent = () =>
			this.active === active && !active.signal.aborted && isValid();
		this.publish({ status: "running", progress: 0, mediaId: request.mediaId });
		try {
			const solveStarted = performance.now();
			const result = await adapter.run(structuredClone(request), {
				signal: active.signal,
				onProgress: (progress) => {
					if (isCurrent())
						this.publish({
							...this.state,
							progress: Number.isFinite(progress)
								? Math.max(0, Math.min(1, progress))
								: 0,
						});
				},
			});
			solveMs = performance.now() - solveStarted;
			if (!isCurrent()) return;
			if (
				result.version !== 1 ||
				(result.disposition !== undefined &&
					result.disposition !== "accepted" &&
					result.disposition !== "diagnostic") ||
				typeof result.algorithmId !== "string" ||
				!result.algorithmId ||
				!isDualLensCalibration(result.calibration)
			) {
				throw new Error("Invalid online calibration result");
			}
			if (isOnlineCalibrationDebugEnabled()) logSolveResult(request, result);
			if (result.disposition === "diagnostic") {
				outcome = "diagnostic";
				this.publish({
					...this.state,
					status: "diagnostic",
					progress: 1,
					message:
						typeof result.diagnostics?.acceptanceReason === "string"
							? result.diagnostics.acceptanceReason
							: undefined,
				});
				return;
			}
			this.publish({ ...this.state, status: "applying", progress: 1 });
			publicationAttempted = true;
			const applyStarted = performance.now();
			await commit(
				{
					version: 1,
					calibration: structuredClone(result.calibration),
					algorithmId: result.algorithmId,
					sourceTime: request.sourceTime,
					updatedAt: Date.now(),
				},
				isCurrent,
			);
			applyMs = performance.now() - applyStarted;
			if (isCurrent()) {
				outcome = "success";
				if (isOnlineCalibrationDebugEnabled())
					console.info("[online-calibration] applied", {
						traceId: request.traceId,
						mediaId: request.mediaId,
						algorithmId: result.algorithmId,
					});
				this.publish({ ...this.state, status: "success" });
			}
		} catch (error) {
			if (!isCurrent()) return;
			outcome = "failed";
			let rollbackError: string | undefined;
			if (publicationAttempted) {
				try {
					await commit(previous, isCurrent);
				} catch (rollback) {
					rollbackError =
						rollback instanceof Error ? rollback.message : String(rollback);
				}
			}
			if (isCurrent()) {
				console.error("[online-calibration] failed", {
					traceId: request.traceId,
					mediaId: request.mediaId,
					phase: publicationAttempted ? "apply" : "solve",
					error: error instanceof Error ? error.message : String(error),
					rollbackError,
				});
				this.publish({
					...this.state,
					status: "failed",
					error: `${error instanceof Error ? error.message : String(error)}${rollbackError ? `; restore failed: ${rollbackError}` : ""}`,
				});
			}
		} finally {
			if (outcome !== "cancelled" && isOnlineCalibrationDebugEnabled())
				console.info("[online-calibration] run-timing", {
					traceId: request.traceId,
					mediaId: request.mediaId,
					outcome,
					solveMs,
					applyMs,
					totalMs: performance.now() - started,
				});
			if (this.active === active) {
				this.active = null;
				if (this.releaseActiveLock === releaseLock) {
					this.releaseActiveLock = null;
					releaseLock();
				}
				if (
					this.state.status === "running" ||
					this.state.status === "applying" ||
					this.state.status === "stopping"
				) {
					this.publish({ ...this.state, status: "cancelled" });
				} else this.publish({ ...this.state });
			}
		}
	}

	async reset(
		mediaId: string,
		commit: Commit,
		isValid: () => boolean,
	): Promise<void> {
		if (this.isLocked || isEditorOperationLocked()) return;
		const active = new AbortController();
		this.active = active;
		const releaseLock = acquireEditorOperationLock();
		this.releaseActiveLock = releaseLock;
		const isCurrent = () =>
			this.active === active && !active.signal.aborted && isValid();
		this.publish({ status: "restoring", progress: 1, mediaId });
		try {
			await commit(undefined, isCurrent);
			if (isCurrent()) this.publish({ status: "reset", progress: 0, mediaId });
		} catch (error) {
			if (isCurrent()) {
				console.error("[online-calibration] failed", {
					mediaId,
					phase: "reset",
					error: error instanceof Error ? error.message : String(error),
				});
				this.publish({
					status: "failed",
					progress: 0,
					mediaId,
					error: error instanceof Error ? error.message : String(error),
				});
			}
		} finally {
			if (this.active === active) {
				this.active = null;
				if (this.releaseActiveLock === releaseLock) {
					this.releaseActiveLock = null;
					releaseLock();
				}
				this.publish({
					...this.state,
					...(active.signal.aborted ? { status: "cancelled" as const } : {}),
				});
			}
		}
	}
}
