export type UpdatePhase =
	| "unsupported"
	| "idle"
	| "checking"
	| "current"
	| "available"
	| "downloading"
	| "ready"
	| "installing"
	| "error";
export interface DesktopUpdate {
	version: string;
	download(progress: (received: number, total?: number) => void): Promise<void>;
	install(): Promise<void>;
	close?(): Promise<void>;
}
export interface UpdateBackend {
	currentVersion: string;
	check(): Promise<DesktopUpdate | null>;
}
export interface UpdateState {
	phase: UpdatePhase;
	currentVersion: string;
	version?: string;
	received: number;
	total?: number;
	error?: string;
	aboutOpen: boolean;
}

// One application-owned operation survives dialog and route unmounts.
export function createDesktopUpdater() {
	let backend: UpdateBackend | undefined;
	let update: DesktopUpdate | null = null;
	let started = false;
	let busy = false;
	let pending: Promise<void> | undefined;
	let state: UpdateState = {
		phase: "unsupported",
		currentVersion: "",
		received: 0,
		aboutOpen: false,
	};
	const listeners = new Set<() => void>();
	const set = (patch: Partial<UpdateState>) => {
		state = { ...state, ...patch };
		for (const listener of listeners) listener();
	};
	const run = (operation: () => Promise<void>) => {
		if (busy) return pending ?? Promise.resolve();
		busy = true;
		pending = operation()
			.catch(() => {
				set({ phase: "error", error: "update_failed" });
			})
			.finally(() => {
				busy = false;
			});
		return pending;
	};
	const check = () =>
		run(async () => {
			if (!backend || state.phase === "ready") return;
			const previous = update;
			update = null;
			set({ phase: "checking", error: undefined, version: undefined });
			await previous?.close?.();
			update = await backend.check();
			set({
				phase: update ? "available" : "current",
				version: update?.version,
				received: 0,
				total: undefined,
			});
		});
	return {
		setCurrentVersion: (currentVersion: string) => set({ currentVersion }),
		getState: () => state,
		subscribe: (listener: () => void) => {
			listeners.add(listener);
			return () => {
				listeners.delete(listener);
			};
		},
		configure(value: UpdateBackend) {
			if (!backend) {
				backend = value;
				set({ phase: "idle", currentVersion: value.currentVersion });
			}
		},
		start() {
			if (!started && backend) {
				started = true;
				void check();
			}
		},
		check,
		setAboutOpen: (aboutOpen: boolean) => set({ aboutOpen }),
		download: () =>
			run(async () => {
				if (!update || state.phase === "ready") return;
				set({
					phase: "downloading",
					received: 0,
					total: undefined,
					error: undefined,
				});
				await update.download((received, total) => set({ received, total }));
				set({ phase: "ready" });
			}),
		install: () =>
			run(async () => {
				if (!update || state.phase !== "ready") return;
				set({ phase: "installing", error: undefined });
				try {
					await update.install();
				} catch {
					set({ phase: "ready", error: "update_failed" });
				}
			}),
	};
}

export const desktopUpdater = createDesktopUpdater();
