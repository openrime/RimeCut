export function amplitudeToDb(value: number): number {
	return value > 0 && Number.isFinite(value)
		? Math.max(-60, Math.min(0, 20 * Math.log10(value)))
		: -60;
}

/** A missing report is not a measured silent sample. */
export class MeterReadings {
	readonly levels = new Float32Array(2);
	private sequence = -1;
	private measuredAt = 0;

	update(
		peaks: Float32Array,
		sequence: number,
		now: number,
		active: boolean,
	): void {
		if (sequence !== this.sequence) {
			this.sequence = sequence;
			this.measuredAt = now;
			this.levels.set(peaks);
			peaks.fill(0);
		}
		if (!active || now - this.measuredAt > 250) this.levels.fill(0);
	}
}

export class MeterChannel {
	db = -60;
	peakDb = -60;
	private heldDb = -60;
	private holdUntil = 0;

	reset(): void {
		this.db = this.peakDb = this.heldDb = -60;
		this.holdUntil = 0;
	}

	update(amplitude: number, now: number): void {
		this.db = amplitudeToDb(amplitude);
		const decayed = Math.max(
			-60,
			this.heldDb - Math.max(0, now - this.holdUntil) * 0.02,
		);
		if (this.db > decayed) {
			this.heldDb = this.db;
			this.holdUntil = now + 1000;
			this.peakDb = this.db;
		} else {
			this.peakDb = decayed;
		}
	}
}
