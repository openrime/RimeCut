export const SCOPE_KINDS = [
	"rgb-parade",
	"rgb-overlay",
	"vectorscope",
] as const;
export type ScopeKind = (typeof SCOPE_KINDS)[number];

export interface ScopeConfiguration {
	readonly enabled: boolean;
	readonly generation: number;
	readonly kindsMask: number;
}

/** Owns its bitmap until the receiver closes it and acknowledges delivery. */
export interface ScopeFrame {
	readonly surfaceId: string;
	readonly resourceEpoch: number;
	readonly generation: number;
	readonly sequence: number;
	readonly sourceRevision: number;
	readonly timeMicroseconds: number;
	readonly sourceKind: string;
	readonly bitmap: ImageBitmap;
}

export interface ScopeWorkerSource {
	configureScopes(
		surfaceId: string,
		configuration: ScopeConfiguration,
	): Promise<void>;
	subscribeScopeFrames(listener: (frame: ScopeFrame) => void): {
		unsubscribe(): void;
	};
	acknowledgeScopeFrame(
		surfaceId: string,
		generation: number,
		sequence: number,
		resourceEpoch: number,
	): void;
}

/** Borrowed only for the synchronous listener invocation; never retain bitmap. */
export interface ScopeResult {
	readonly kind: ScopeKind;
	readonly width: number;
	readonly height: number;
	readonly sourceX: number;
	readonly bitmap: ImageBitmap;
}
export type ScopeResultListener = (result: ScopeResult) => void;
