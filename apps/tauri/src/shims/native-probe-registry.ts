import { invokeNative } from "../tauri/native-plugin";

export interface RetainedProbeClaim {
	readonly probeId: string;
	/** Ownership moved to the destination decoder ID. */
	complete(): void;
	/** Transfer failed before ownership moved; close the retained probe. */
	release(): Promise<void>;
}

type ProbeEntry = {
	readonly probeId: string;
	readonly timeout: ReturnType<typeof setTimeout>;
};

/**
 * Owns short-lived import probe decoders until one playback session claims
 * them. Every unclaimed/replaced/failed probe is closed exactly once.
 */
export class RetainedProbeRegistry {
	private readonly entries = new Map<string, ProbeEntry>();
	private readonly closing = new Set<string>();

	constructor(
		private readonly closeProbe: (probeId: string) => Promise<void>,
		private readonly retentionMs = 15_000,
	) {}

	retain(sourceIdentity: string, probeId: string): void {
		const previous = this.entries.get(sourceIdentity);
		if (previous) {
			clearTimeout(previous.timeout);
			this.entries.delete(sourceIdentity);
			void this.closeOnce(previous.probeId);
		}
		const timeout = setTimeout(() => {
			const current = this.entries.get(sourceIdentity);
			if (current?.probeId !== probeId) return;
			this.entries.delete(sourceIdentity);
			void this.closeOnce(probeId);
		}, this.retentionMs);
		this.entries.set(sourceIdentity, { probeId, timeout });
	}

	claim(sourceIdentity: string): RetainedProbeClaim | null {
		const entry = this.entries.get(sourceIdentity);
		if (!entry) return null;
		this.entries.delete(sourceIdentity);
		clearTimeout(entry.timeout);
		let settled = false;
		return {
			probeId: entry.probeId,
			complete() {
				settled = true;
			},
			release: async () => {
				if (settled) return;
				settled = true;
				await this.closeOnce(entry.probeId);
			},
		};
	}

	async clear(): Promise<void> {
		const entries = [...this.entries.values()];
		this.entries.clear();
		for (const entry of entries) clearTimeout(entry.timeout);
		await Promise.all(entries.map((entry) => this.closeOnce(entry.probeId)));
	}

	get size(): number {
		return this.entries.size;
	}

	private async closeOnce(probeId: string): Promise<void> {
		if (this.closing.has(probeId)) return;
		this.closing.add(probeId);
		try {
			await this.closeProbe(probeId);
		} finally {
			this.closing.delete(probeId);
		}
	}
}

export const retainedProbeRegistry = new RetainedProbeRegistry(
	async (probeId) => {
		await invokeNative("native-codec", "media_close", { mediaId: probeId });
	},
);
