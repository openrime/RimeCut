import { describe, expect, it } from "bun:test";
import { sampleAtLocalTime } from "../track-projection";
import type { ProjectedTrack, TrackSample } from "../track-projection";

const samples: [TrackSample, TrackSample, TrackSample] = [
	0, 12_000, 24_000,
].map((time, index) => ({
	t_ticks: time,
	lat: 45 + index * 0.01,
	lon: -75 - index * 0.01,
	alt: index * 10,
	speedMps: index * 5,
	dop: undefined,
	isAcquired: true,
})) as [TrackSample, TrackSample, TrackSample];
const track: ProjectedTrack = {
	samples,
	bbox: { minLat: 45, maxLat: 45.02, minLon: -75.02, maxLon: -75 },
	originUs: 0,
};

describe("GNSS source timestamp sampling", () => {
	it("queries irregular timestamps instead of uniform sample indices", () => {
		const irregular = {
			...track,
			samples: [
				samples[0],
				{ ...samples[1], t_ticks: 24_000 },
				{ ...samples[2], t_ticks: 120_000 },
			],
		};
		expect(sampleAtLocalTime(irregular, 12_000)?.lat).toBeCloseTo(45.005, 9);
	});
	it("finds exact points and interpolates between timestamps", () => {
		expect(sampleAtLocalTime(track, 12_000)?.lat).toBeCloseTo(45.01, 9);
		expect(sampleAtLocalTime(track, 6_000)?.lat).toBeCloseTo(45.005, 9);
	});
	it("clamps at sequence boundaries", () => {
		expect(sampleAtLocalTime(track, -100)?.lat).toBe(45);
		expect(sampleAtLocalTime(track, 999_999)?.lat).toBeCloseTo(45.02, 9);
	});
	it("holds the last fix across unlocked samples without interpolating through Null Island", () => {
		const gap = {
			...track,
			samples: [
				samples[0],
				{ ...samples[1], lat: 0, lon: 0, isAcquired: false },
				samples[2],
			],
		};
		expect(sampleAtLocalTime(gap, 6_000)?.lat).toBe(45);
		expect(sampleAtLocalTime(gap, 18_000)?.lat).toBe(45);
		expect(sampleAtLocalTime(gap, 24_000)?.lat).toBeCloseTo(45.02, 9);
	});
	it("has no position before the first fix or with an empty sequence", () => {
		expect(
			sampleAtLocalTime(
				{
					...track,
					samples: [{ ...samples[0], isAcquired: false }, samples[1]],
				},
				0,
			),
		).toBeNull();
		expect(sampleAtLocalTime({ ...track, samples: [] }, 0)).toBeNull();
	});
});
