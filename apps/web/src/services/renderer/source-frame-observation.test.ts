import { expect, test } from "bun:test";
import { frameSourceObservations } from "./source-frame-observation";

test("source observations join decoded PTS and animation time for every rendered occurrence", () => {
	const entries = [
		{
			occurrenceId: "main/video-a",
			elementId: "video-a",
			localTime: 6_876_000,
			sourceTime: 6_875_000,
		},
		{
			occurrenceId: "main/video-b",
			elementId: "video-b",
			localTime: 0,
			sourceTime: 0,
		},
	];
	const samples = new Map([
		["main/video-a", { timestamp: 57.300007 }],
		["main/video-b", { timestamp: 0.123456 }],
	]);
	expect(frameSourceObservations(entries, samples)).toEqual([
		{
			instanceKey: "main/video-a",
			elementId: "video-a",
			sourcePtsUs: 57_300_007,
			elementLocalTime: 6_876_000,
		},
		{
			instanceKey: "main/video-b",
			elementId: "video-b",
			sourcePtsUs: 123_456,
			elementLocalTime: 0,
		},
	]);
});

test("an occurrence whose sample never decoded is not a presented observation", () => {
	const entries = [
		{
			occurrenceId: "main/ready",
			elementId: "ready",
			localTime: 120_000,
		},
		{
			occurrenceId: "main/pending",
			elementId: "pending",
			localTime: 0,
		},
	];
	const observations = frameSourceObservations(
		entries,
		new Map([["main/ready", { timestamp: 2.5 }]]),
	);
	expect(observations.map((frame) => frame.elementId)).toEqual(["ready"]);
	expect(observations[0]?.sourcePtsUs).toBe(2_500_000);
});

test("metadata source ticks stand in when a sample exposes no timestamp", () => {
	const observations = frameSourceObservations(
		[
			{
				occurrenceId: "main/native",
				elementId: "native",
				localTime: 60_000,
				sourceTime: 60_000,
			},
		],
		new Map([["main/native", { timestamp: Number.NaN }]]),
	);
	expect(observations).toEqual([
		{
			instanceKey: "main/native",
			elementId: "native",
			sourcePtsUs: 500_000,
			elementLocalTime: 60_000,
		},
	]);
});

test("a non-finite decoded timestamp and source ticks publish no observation", () => {
	const observations = frameSourceObservations(
		[
			{
				occurrenceId: "main/broken",
				elementId: "broken",
				localTime: 0,
				sourceTime: Number.NaN,
			},
		],
		new Map([["main/broken", { timestamp: Number.POSITIVE_INFINITY }]]),
	);
	expect(observations).toEqual([]);
});
