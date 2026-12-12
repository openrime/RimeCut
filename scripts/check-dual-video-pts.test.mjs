import { expect, test } from "bun:test";
import {
	analyzeCodecPictures,
	analyzeTimelines,
	buildIncidentSummary,
	buildVerticalAxes,
	classifyDropOrigin,
	formatVerticalAxis,
	inspectTimeline,
	parseTimeBase,
} from "./check-dual-video-pts.mjs";

function stream(index, timeBaseText, pts) {
	return {
		index,
		timeBaseText,
		timeBase: parseTimeBase(timeBaseText),
		pts: pts.map((value) => (value === null ? null : BigInt(value))),
	};
}

test("accepts two uniform timelines aligned across different time bases", () => {
	const report = analyzeTimelines([
		stream(0, "1/15360", [1024, 0, 512]),
		stream(2, "1/3000", [200, 0, 100]),
	]);

	expect(report.passed).toBe(true);
	expect(report.issues).toEqual([]);
	expect(report.comparison.mismatchCount).toBe(0);
	expect(report.streams[0].pts).toEqual([0n, 512n, 1024n]);
	expect(report.streams[1].pts).toEqual([0n, 100n, 200n]);
});

test("reports non-uniform PTS and every misaligned frame position", () => {
	const report = analyzeTimelines([
		stream(0, "1/1000", [0, 40, 120, 160]),
		stream(1, "1/1000", [0, 40, 80, 120]),
	]);

	expect(report.passed).toBe(false);
	expect(report.streams[0].expectedStep).toBe(40n);
	expect(report.streams[0].irregularCount).toBe(1);
	expect(report.streams[0].irregular[0]).toEqual({
		fromFrame: 1,
		toFrame: 2,
		fromPts: 40n,
		toPts: 120n,
		delta: 80n,
	});
	expect(report.comparison.mismatchCount).toBe(2);
	expect(report.issues).toContain(
		"video PTS differs at 2 presentation-order frame positions",
	);
});

test("rejects duplicate and missing timestamps", () => {
	const inspected = inspectTimeline(stream(0, "1/1000", [0, 40, 40, null, 80]));

	expect(inspected.uniform).toBe(false);
	expect(inspected.missingPts).toBe(1);
	expect(inspected.irregularCount).toBe(1);
	expect(inspected.irregular[0].delta).toBe(0n);
});

test("requires exactly two video streams", () => {
	const report = analyzeTimelines([
		stream(0, "1/1000", [0, 40]),
		stream(1, "1/1000", [0, 40]),
		stream(2, "1/1000", [0, 40]),
	]);

	expect(report.passed).toBe(false);
	expect(report.comparison).toBeNull();
	expect(report.issues).toEqual(["expected exactly 2 video streams, found 3"]);
});

test("rejects unequal frame counts even when common PTS align", () => {
	const report = analyzeTimelines([
		stream(0, "1/1000", [0, 40, 80]),
		stream(1, "1/1000", [0, 40]),
	]);

	expect(report.passed).toBe(false);
	expect(report.comparison.mismatchCount).toBe(1);
	expect(report.issues).toContain(
		"video frame counts differ: stream 0 has 3, stream 1 has 2",
	);
});

test("finds missing encoded pictures from H.264 POC gaps", () => {
	const diagnostic = analyzeCodecPictures(
		[
			{ packet: 0, pts: 0n, key: true, poc: 0 },
			{ packet: 1, pts: 512n, key: false, poc: 26 },
			{ packet: 2, pts: 22_008n, key: false, poc: 28 },
			{ packet: 3, pts: 22_520n, key: false, poc: 30 },
		],
		65_536,
	);

	expect(diagnostic.expectedPocStep).toBe(2);
	expect(diagnostic.missingPictures).toBe(12);
	expect(diagnostic.anomalyCount).toBe(1);
	expect(diagnostic.gaps[0]).toMatchObject({
		fromPacket: 0,
		toPacket: 1,
		fromPoc: 0,
		toPoc: 26,
		missingPictures: 12,
	});
});

test("classifies continuous codec order with PTS gaps as timestamp-only", () => {
	const timeline = analyzeTimelines([
		stream(0, "1/1000", [0, 40, 120]),
		stream(1, "1/1000", [0, 40, 120]),
	]);
	const diagnosis = classifyDropOrigin(
		timeline,
		[
			{ status: "checked", missingPictures: 0 },
			{ status: "checked", missingPictures: 0 },
		],
		{ clean: true },
	);

	expect(diagnosis.kind).toBe("timestamp-only");
});

test("classifies codec POC gaps as pictures absent from final bitstream", () => {
	const timeline = analyzeTimelines([
		stream(0, "1/1000", [0, 40, 120]),
		stream(1, "1/1000", [0, 40, 120]),
	]);
	const diagnosis = classifyDropOrigin(
		timeline,
		[
			{ status: "checked", missingPictures: 12 },
			{ status: "checked", missingPictures: 12 },
		],
		{ clean: true },
	);

	expect(diagnosis.kind).toBe("missing-from-final-bitstream");
	expect(diagnosis.summary).toContain("cannot distinguish");
});

test("summarizes one shared opening incident and persistent offset", () => {
	const timeline = analyzeTimelines([
		stream(0, "1/1000", [0, 40, 1760, 1801, 1841]),
		stream(1, "1/1000", [0, 40, 1720, 1760, 1800]),
	]);
	const incident = buildIncidentSummary(timeline, [
		{
			streamIndex: 0,
			status: "checked",
			missingPictures: 12,
			gaps: [{ missingPictures: 12 }],
		},
		{
			streamIndex: 1,
			status: "checked",
			missingPictures: 12,
			gaps: [{ missingPictures: 12 }],
		},
	]);

	expect(incident.singleSharedIncident).toBe(true);
	expect(incident.persistentMisalignment).toBe(true);
	expect(incident.streams[0].largeGaps).toHaveLength(1);
	expect(incident.streams[0].largeGaps[0].nominalIntervals).toBe(43);
	const nonZeroOffsets = timeline.comparison.offsets.filter(
		(offset) => offset.numerator !== 0n,
	);
	expect(nonZeroOffsets).toEqual([
		{ numerator: 41n, denominator: 1000n, count: 2 },
		{ numerator: 1n, denominator: 25n, count: 1 },
	]);
	expect(timeline.comparison.firstMismatchFrame).toBe(2);
	expect(timeline.comparison.lastMismatchFrame).toBe(4);
});

test("renders POC and PTS gaps on one vertical frame axis", () => {
	const timeline = analyzeTimelines([
		stream(0, "1/1000", [0, 40, 1760, 1801]),
		stream(1, "1/1000", [0, 40, 1720, 1760]),
	]);
	const codecDiagnostics = [
		{
			streamIndex: 0,
			status: "checked",
			expectedPocStep: 2,
			missingPictures: 12,
			gaps: [
				{
					fromPacket: 0,
					toPacket: 1,
					fromPoc: 0,
					toPoc: 26,
					missingPictures: 12,
					context: [
						{ packet: 0, poc: 0 },
						{ packet: 1, poc: 26 },
						{ packet: 2, poc: 28 },
						{ packet: 3, poc: 30 },
					],
				},
			],
		},
		{
			streamIndex: 1,
			status: "checked",
			expectedPocStep: 2,
			missingPictures: 12,
			gaps: [
				{
					fromPacket: 0,
					toPacket: 1,
					fromPoc: 0,
					toPoc: 26,
					missingPictures: 12,
					context: [
						{ packet: 0, poc: 0 },
						{ packet: 1, poc: 26 },
						{ packet: 2, poc: 28 },
						{ packet: 3, poc: 30 },
					],
				},
			],
		},
	];

	const [axis] = buildVerticalAxes(timeline, codecDiagnostics);
	const output = formatVerticalAxis(axis, timeline.streams);
	expect(output).toContain("0 | POC   0  PTS        0");
	expect(output).toContain("POC GAP: 12 missing (0->26)");
	expect(output).toContain("1 | POC  26  PTS       40");
	expect(output).toContain("PTS GAP: 1720 ticks");
	expect(output).toContain("PTS GAP: 1680 ticks");
	expect(output).toContain("2 | POC  28  PTS     1760");
});
