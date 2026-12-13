export type UpdatePhase =
	| "unsupported"
	| "idle"
	| "checking"
	| "current"
	| "available"
	| "error";
export interface DesktopUpdate {
	version: string;
	openRelease(): Promise<void>;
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
}

/** A release advisory owns checks, never installer bytes or installation. */
export function createDesktopUpdater() {
	let backend: UpdateBackend | undefined;
	let update: DesktopUpdate | null = null;
	let started = false;
	let pending: Promise<void> | undefined;
	let state: UpdateState = {
		phase: "unsupported",
		currentVersion: "",
		aboutOpen: false,
	};
	const listeners = new Set<() => void>();
	const set = (patch: Partial<UpdateState>) => {
		state = { ...state, ...patch };
		for (const listener of listeners) listener();
	};
	const run = (operation: () => Promise<void>) => {
		if (pending) return pending;
		pending = operation()
			.catch(() =>
				set({ phase: update ? "available" : "error", error: "update_failed" }),
			)
			.finally(() => {
				pending = undefined;
			});
		return pending;
	};
	const check = () =>
		run(async () => {
			if (!backend) return;
			set({ phase: "checking", error: undefined });
			const candidate = await backend.check();
			update = candidate;
			set({
				phase: update ? "available" : "current",
				version: update?.version,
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
		setAboutOpen: (aboutOpen: boolean) => set({ aboutOpen }),
		openRelease: () =>
			run(async () => {
				if (update) {
					set({ error: undefined });
					await update.openRelease();
				}
			}),
	};
}

export const desktopUpdater = createDesktopUpdater();
