import { normalizeRenderError } from "@rimecut/api";
import type {
	AnyInjectionHandler,
	InjectionHandler,
	InjectionPointId,
	InjectionPointMap,
} from "@rimecut/api";

export class InjectionDispatcher {
	private readonly handlers = new Map<
		InjectionPointId,
		AnyInjectionHandler[]
	>();
	private readonly listeners = new Set<() => void>();

	subscribe(listener: () => void): () => void {
		this.listeners.add(listener);
		return () => {
			this.listeners.delete(listener);
		};
	}

	private notify(): void {
		for (const listener of this.listeners) {
			try {
				listener();
			} catch (error) {
				console.error("[InjectionDispatcher] listener error:", error);
			}
		}
	}

	register<P extends InjectionPointId>(handler: InjectionHandler<P>): void {
		const list = this.handlers.get(handler.point) ?? [];
		list.push(handler as AnyInjectionHandler);
		list.sort((left, right) => (left.priority ?? 0) - (right.priority ?? 0));
		this.handlers.set(handler.point, list);
		this.notify();
	}

	unregisterFeature(featureId: string): void {
		let changed = false;
		for (const [point, handlers] of this.handlers) {
			const remaining = handlers.filter(
				(handler) => handler.featureId !== featureId,
			);
			if (remaining.length !== handlers.length) {
				changed = true;
				if (remaining.length === 0) this.handlers.delete(point);
				else this.handlers.set(point, remaining);
			}
		}
		if (changed) this.notify();
	}

	dispatch<P extends InjectionPointId>(
		point: P,
		ctx: InjectionPointMap[P]["ctx"],
	): InjectionPointMap[P]["result"][] {
		const handlers = (this.handlers.get(point) ?? []) as InjectionHandler<P>[];
		const results: InjectionPointMap[P]["result"][] = [];
		for (const handler of handlers) {
			try {
				const result = handler.handle(ctx);
				if (isPromise(result)) {
					void result.catch((error) => {
						console.error(
							`[InjectionDispatcher] rejected Promise at synchronous point "${point}" from "${handler.featureId}":`,
							error,
						);
					});
					throw new TypeError(
						`handler returned a Promise from synchronous injection point "${point}"`,
					);
				}
				results.push(result);
			} catch (error) {
				console.error(
					`[InjectionDispatcher] handler error at "${point}" from "${handler.featureId}":`,
					error,
				);
				if (point === "media.sourceAdmission") {
					results.push({
						claimed: true,
						admitted: false,
						rejection: {
							status: "invalid",
							cause: error instanceof Error ? error.message : String(error),
						},
					} as InjectionPointMap[P]["result"]);
				} else if (point === "media.telemetryExtract") {
					results.push({
						claimed: true,
						error: error instanceof Error ? error.message : String(error),
					} as InjectionPointMap[P]["result"]);
				}
			}
		}
		return results;
	}

	async dispatchAsync<P extends InjectionPointId>(
		point: P,
		ctx: InjectionPointMap[P]["ctx"],
	): Promise<InjectionPointMap[P]["result"][]> {
		const handlers = (this.handlers.get(point) ?? []) as InjectionHandler<P>[];
		const results: InjectionPointMap[P]["result"][] = [];
		for (const handler of handlers) {
			try {
				results.push(await handler.handle(ctx));
			} catch (error) {
				if (
					point === "render.prepareFrame" &&
					normalizeRenderError(error).code === "frame-preparation-failed"
				) {
					throw error;
				}
				console.error(
					`[InjectionDispatcher] async handler error at "${point}" from "${handler.featureId}":`,
					error,
				);
				if (point === "media.sourceAdmission") {
					results.push({
						claimed: true,
						admitted: false,
						rejection: {
							status: "invalid",
							cause: error instanceof Error ? error.message : String(error),
						},
					} as InjectionPointMap[P]["result"]);
				} else if (point === "media.telemetryExtract") {
					results.push({
						claimed: true,
						error: error instanceof Error ? error.message : String(error),
					} as InjectionPointMap[P]["result"]);
				}
			}
		}
		return results;
	}

	dispatchFirst<P extends InjectionPointId>(
		point: P,
		ctx: InjectionPointMap[P]["ctx"],
	): InjectionPointMap[P]["result"] | undefined {
		return this.dispatch(point, ctx).find((result) => result != null);
	}

	has(point: InjectionPointId): boolean {
		return (this.handlers.get(point)?.length ?? 0) > 0;
	}

	clear(): void {
		this.handlers.clear();
		this.notify();
	}
}

function isPromise(value: unknown): value is Promise<unknown> {
	return (
		typeof value === "object" &&
		value !== null &&
		"then" in value &&
		typeof (value as { then?: unknown }).then === "function"
	);
}

export const injectionDispatcher = new InjectionDispatcher();
