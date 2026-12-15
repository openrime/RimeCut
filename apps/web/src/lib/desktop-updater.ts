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
export interface UpdateProgress {
	received: number;
	total: number;
}
export interface DesktopUpdate {
	version: string;
	openRelease(): Promise<void>;
	installer?: {
		download(onProgress: (progress: UpdateProgress) => void): Promise<void>;
		install(): Promise<void>;
	};
}
export interface UpdateBackend {
	currentVersion: string;
	check(): Promise<DesktopUpdate | null>;
}
export interface UpdateState {
	phase: UpdatePhase;
	currentVersion: string;
	version?: string;
	error?: string;
	aboutOpen: boolean;
	canInstall: boolean;
	progress?: UpdateProgress;
}

/** Shared update lifecycle; the host owns installer bytes and process handoff. */
export function createDesktopUpdater() {
	let backend: UpdateBackend | undefined;
	let update: DesktopUpdate | null = null;
	let started = false;
	let pending: Promise<void> | undefined;
	let state: UpdateState = {
		phase: "unsupported",
		currentVersion: "",
		aboutOpen: false,
		canInstall: false,
	};
	const listeners = new Set<() => void>();
	const set = (patch: Partial<UpdateState>) => {
		state = { ...state, ...patch };
		for (const listener of listeners) listener();
	};
	const run = (operation: () => Promise<void>, recovery?: UpdatePhase) => {
		if (pending) return pending;
		pending = operation()
			.catch(() =>
				set({
					phase: recovery ?? (update ? "available" : "error"),
					error: "update_failed",
					progress: undefined,
				}),
			)
			.finally(() => {
				pending = undefined;
			});
		return pending;
	};
	const check = () =>
		run(async () => {
			if (!backend) return;
			if (state.phase === "ready" || state.phase === "installing") return;
			set({ phase: "checking", error: undefined });
			const candidate = await backend.check();
			update = candidate;
			set({
				phase: update ? "available" : "current",
				version: update?.version,
				canInstall: Boolean(update?.installer),
			});
		});
	return {
		getState: () => state,
		subscribe(listener: () => void) {
			listeners.add(listener);
			return () => {
				listeners.delete(listener);
			};
		},
		setCurrentVersion: (currentVersion: string) => set({ currentVersion }),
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
		download: () =>
			run(async () => {
				if (!update?.installer || state.phase !== "available") return;
				set({ phase: "downloading", error: undefined, progress: undefined });
				await update.installer.download((progress) => set({ progress }));
				set({ phase: "ready", progress: undefined });
			}),
		install: () =>
			run(async () => {
				if (!update?.installer || state.phase !== "ready") return;
				set({ phase: "installing", error: undefined });
				await update.installer.install();
			}, "ready"),
		setAboutOpen: (aboutOpen: boolean) => {
			if (!aboutOpen && state.phase === "installing") return;
			set({ aboutOpen });
		},
		openRelease: () =>
			run(async () => {
				if (update) {
					const phase = state.phase;
					set({ error: undefined });
					try {
						await update.openRelease();
					} catch {
						set({ phase, error: "update_failed" });
					}
				}
			}),
	};
}

export const desktopUpdater = createDesktopUpdater();
