#!/usr/bin/env bun

import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { createInterface } from "node:readline";

const FFPROBE = process.env.FFPROBE_PATH ?? "ffprobe";
const FFMPEG = process.env.FFMPEG_PATH ?? "ffmpeg";
const MAX_EXAMPLES = 5;

export function parseTimeBase(value) {
	const match = /^(\d+)\/(\d+)$/.exec(value);
	if (!match || match[1] === "0" || match[2] === "0") {
		throw new Error(`invalid video time_base: ${value}`);
	}
	return { numerator: BigInt(match[1]), denominator: BigInt(match[2]) };
}

function mode(values) {
	const counts = new Map();
	for (const value of values) {
		const key = value.toString();
		counts.set(key, (counts.get(key) ?? 0) + 1);
	}
	let best;
	let bestCount = -1;
	for (const [key, count] of counts) {
		if (count > bestCount) {
			best = BigInt(key);
			bestCount = count;
		}
	}
	return best;
}
function gcd(left, right) {
	left = left < 0n ? -left : left;
	right = right < 0n ? -right : right;
	while (right !== 0n) [left, right] = [right, left % right];
	return left;
}

function timestampOffset(leftPts, leftTimeBase, rightPts, rightTimeBase) {
	let numerator =
		leftPts * leftTimeBase.numerator * rightTimeBase.denominator -
		rightPts * rightTimeBase.numerator * leftTimeBase.denominator;
	let denominator = leftTimeBase.denominator * rightTimeBase.denominator;
	const divisor = gcd(numerator, denominator);
	if (divisor !== 0n) {
		numerator /= divisor;
		denominator /= divisor;
	}
	return { numerator, denominator };
}
export function analyzeCodecPictures(pictures, pocModulus) {
	const deltas = [];
	for (let index = 1; index < pictures.length; index += 1) {
		if (pictures[index].key) continue;
		let delta = pictures[index].poc - pictures[index - 1].poc;
		if (delta < 0 && pocModulus) delta += pocModulus;
		if (delta > 0) deltas.push(delta);
	}
	const expectedPocStep =
		deltas.length > 0 ? Number(mode(deltas.map(BigInt))) : undefined;
	const gaps = [];
	let missingPictures = 0;
	let anomalyCount = 0;
	for (let index = 1; index < pictures.length; index += 1) {
		if (pictures[index].key || expectedPocStep === undefined) continue;
		let delta = pictures[index].poc - pictures[index - 1].poc;
		if (delta < 0 && pocModulus) delta += pocModulus;
		if (delta === expectedPocStep) continue;
		const missing =
			delta > expectedPocStep && delta % expectedPocStep === 0
				? delta / expectedPocStep - 1
				: 0;
		missingPictures += missing;
		anomalyCount += 1;
		if (gaps.length < MAX_EXAMPLES) {
			gaps.push({
				fromPacket: pictures[index - 1].packet,
				toPacket: pictures[index].packet,
				fromPts: pictures[index - 1].pts,
				toPts: pictures[index].pts,
				fromPoc: pictures[index - 1].poc,
				toPoc: pictures[index].poc,
				delta,
				missingPictures: missing,
			});
		}
	}
	return {
		expectedPocStep,
		missingPictures,
		anomalyCount,
		gaps: gaps.map((gap) => ({
			...gap,
			context: pictures.slice(
				Math.max(0, gap.fromPacket - 1),
				Math.min(pictures.length, gap.toPacket + 3),
			),
		})),
	};
}

export function inspectTimeline(stream) {
	const missingPts = stream.pts.filter((pts) => pts === null).length;
	const pts = stream.pts
		.filter((value) => value !== null)
		.toSorted((left, right) => (left < right ? -1 : left > right ? 1 : 0));
	const deltas = pts.slice(1).map((value, index) => value - pts[index]);
	const expectedStep = mode(deltas);
	const irregular = [];
	let irregularCount = 0;

	for (let index = 0; index < deltas.length; index += 1) {
		if (deltas[index] === expectedStep && deltas[index] > 0n) continue;
		irregularCount += 1;
		if (irregular.length < MAX_EXAMPLES) {
			irregular.push({
				fromFrame: index,
				toFrame: index + 1,
				fromPts: pts[index],
				toPts: pts[index + 1],
				delta: deltas[index],
			});
		}
	}

	return {
		...stream,
		pts,
		frameCount: stream.pts.length,
		missingPts,
		expectedStep,
		irregularCount,
		irregular,
		uniform:
			missingPts === 0 &&
			pts.length >= 2 &&
			expectedStep !== undefined &&
			expectedStep > 0n &&
			irregularCount === 0,
	};
}
function classifyTimelineIntervals(stream) {
	if (stream.expectedStep === undefined) {
		return { largeGaps: [], smallCorrections: [], otherAnomalies: [] };
	}
	const largeGaps = [];
	const smallCorrections = [];
	const otherAnomalies = [];
	for (const interval of stream.irregular) {
		const detail = {
			...interval,
			nominalIntervals: Number(interval.delta) / Number(stream.expectedStep),
		};
		if (interval.delta >= stream.expectedStep * 2n) largeGaps.push(detail);
		else if (interval.delta > stream.expectedStep)
			smallCorrections.push(detail);
		else otherAnomalies.push(detail);
	}
	return { largeGaps, smallCorrections, otherAnomalies };
}

export function compareTimelines(left, right) {
	const compared = Math.min(left.pts.length, right.pts.length);
	const examples = [];
	const offsetCounts = new Map();
	let mismatchCount = Math.abs(left.pts.length - right.pts.length);
	let firstMismatchFrame = null;
	let lastMismatchFrame = null;
	let alignedAfterFirstMismatch = 0;

	for (let index = 0; index < compared; index += 1) {
		const offset = timestampOffset(
			left.pts[index],
			left.timeBase,
			right.pts[index],
			right.timeBase,
		);
		const key = `${offset.numerator}/${offset.denominator}`;
		const existing = offsetCounts.get(key);
		if (existing) existing.count += 1;
		else offsetCounts.set(key, { ...offset, count: 1 });
		if (offset.numerator === 0n) {
			if (firstMismatchFrame !== null) alignedAfterFirstMismatch += 1;
			continue;
		}
		mismatchCount += 1;
		firstMismatchFrame ??= index;
		lastMismatchFrame = index;
		if (examples.length < MAX_EXAMPLES) {
			examples.push({
				frame: index,
				leftPts: left.pts[index],
				rightPts: right.pts[index],
			});
		}
	}

	const offsets = [...offsetCounts.values()].toSorted(
		(leftOffset, rightOffset) => rightOffset.count - leftOffset.count,
	);
	return {
		mismatchCount,
		examples,
		offsets,
		firstMismatchFrame,
		lastMismatchFrame,
		alignedAfterFirstMismatch,
		mismatchContinuesToEnd:
			firstMismatchFrame !== null &&
			lastMismatchFrame === compared - 1 &&
			alignedAfterFirstMismatch === 0,
	};
}
export function classifyDropOrigin(timelineReport, codecDiagnostics, decode) {
	const hasTimestampGap = timelineReport.streams.some(
		(stream) =>
			stream.expectedStep !== undefined &&
			stream.irregular.some((gap) => gap.delta > stream.expectedStep),
	);
	const checked = codecDiagnostics.filter(
		(diagnostic) => diagnostic.status === "checked",
	);
	const streamsWithMissingPictures = checked.filter(
		(diagnostic) => diagnostic.missingPictures > 0,
	);

	if (streamsWithMissingPictures.length > 0) {
		const detail = streamsWithMissingPictures
			.map(
				(diagnostic) =>
					`stream ${diagnostic.streamIndex}: ${diagnostic.missingPictures}`,
			)
			.join(", ");
		return {
			kind: "missing-from-final-bitstream",
			summary: `Picture positions are absent from the final encoded bitstreams (${detail}). The file alone cannot distinguish frames dropped before/during encoding from encoded packets lost before muxing.`,
		};
	}
	if (!decode.clean) {
		return {
			kind: "bitstream-damage-possible",
			summary:
				"Software decode reported errors. Post-encoding corruption or packet loss is possible, but the final file alone is not proof of where it occurred.",
		};
	}
	if (hasTimestampGap && checked.length === timelineReport.streams.length) {
		return {
			kind: "timestamp-only",
			summary:
				"Codec picture order is continuous while container PTS has gaps. Encoded pictures are present; the defect is in timestamp assignment or muxing after encoding.",
		};
	}
	if (!hasTimestampGap && checked.length === timelineReport.streams.length) {
		return {
			kind: "no-drop-evidence",
			summary:
				"No container timestamp gap, codec picture-order gap, or decode error was found.",
		};
	}
	return {
		kind: "indeterminate",
		summary:
			"Codec picture-order inspection is unsupported for at least one stream, so the final file cannot localize the drop stage.",
	};
}
export function buildVerticalAxes(timelineReport, codecDiagnostics) {
	const checked = codecDiagnostics.filter(
		(diagnostic) => diagnostic.status === "checked",
	);
	const eventGroups = new Map();
	for (const diagnostic of checked) {
		for (const gap of diagnostic.gaps.filter(
			(candidate) => candidate.missingPictures > 0,
		)) {
			const key = `${gap.fromPacket}:${gap.toPacket}`;
			const group = eventGroups.get(key) ?? {
				fromFrame: gap.fromPacket,
				toFrame: gap.toPacket,
				codecGaps: [],
			};
			group.codecGaps.push({
				streamIndex: diagnostic.streamIndex,
				expectedPocStep: diagnostic.expectedPocStep,
				...gap,
			});
			eventGroups.set(key, group);
		}
	}

	return [...eventGroups.values()].map((event) => {
		const ptsIntervals = timelineReport.streams.flatMap((stream) =>
			stream.irregular
				.filter(
					(interval) =>
						stream.expectedStep !== undefined &&
						interval.delta >= stream.expectedStep * 2n &&
						interval.fromFrame >= event.fromFrame &&
						interval.fromFrame <= event.toFrame,
				)
				.map((interval) => ({ streamIndex: stream.index, ...interval })),
		);
		const contextByStream = new Map(
			event.codecGaps.map((gap) => [
				gap.streamIndex,
				new Map(gap.context.map((picture) => [picture.packet, picture])),
			]),
		);
		const startFrame = Math.max(0, event.fromFrame - 1);
		const endFrame = Math.min(
			...timelineReport.streams.map((stream) => stream.pts.length - 1),
			Math.max(
				event.toFrame + 2,
				...ptsIntervals.map((interval) => interval.toFrame + 1),
			),
		);
		const rows = [];
		for (let frame = startFrame; frame <= endFrame; frame += 1) {
			rows.push({
				frame,
				streams: timelineReport.streams.map((stream) => ({
					index: stream.index,
					poc: contextByStream.get(stream.index)?.get(frame)?.poc ?? null,
					pts: stream.pts[frame] ?? null,
				})),
			});
		}
		return { ...event, ptsIntervals, rows };
	});
}
export function buildIncidentSummary(timelineReport, codecDiagnostics) {
	const streams = timelineReport.streams.map((stream) => ({
		index: stream.index,
		...classifyTimelineIntervals(stream),
	}));
	const checkedCodec = codecDiagnostics.filter(
		(diagnostic) => diagnostic.status === "checked",
	);
	const codecGapCounts = checkedCodec.map((diagnostic) => ({
		index: diagnostic.streamIndex,
		gaps: diagnostic.gaps.filter((gap) => gap.missingPictures > 0).length,
		missingPictures: diagnostic.missingPictures,
	}));
	const largeGapCounts = streams.map((stream) => stream.largeGaps.length);
	const singleSharedIncident =
		streams.length === 2 &&
		largeGapCounts.every((count) => count === 1) &&
		streams[0].largeGaps[0].fromFrame === streams[1].largeGaps[0].fromFrame &&
		checkedCodec.length === 2 &&
		codecGapCounts.every((stream) => stream.gaps === 1);
	return {
		streams,
		codecGapCounts,
		singleSharedIncident,
		persistentMisalignment:
			timelineReport.comparison?.mismatchContinuesToEnd ?? false,
	};
}

export function analyzeTimelines(streams) {
	const inspected = streams.map(inspectTimeline);
	if (inspected.length !== 2) {
		return {
			passed: false,
			streams: inspected,
			comparison: null,
			issues: [`expected exactly 2 video streams, found ${inspected.length}`],
		};
	}

	const [left, right] = inspected;
	const issues = [];
	for (const stream of inspected) {
		if (stream.missingPts > 0) {
			issues.push(
				`stream ${stream.index} has ${stream.missingPts} frame packets without PTS`,
			);
		}
		if (stream.pts.length < 2) {
			issues.push(
				`stream ${stream.index} has fewer than 2 timestamped frame packets`,
			);
		} else if (!stream.uniform) {
			issues.push(
				`stream ${stream.index} PTS is not uniform: ${stream.irregularCount} of ${stream.pts.length - 1} intervals differ from the modal step ${stream.expectedStep} ticks`,
			);
		}
	}
	if (left.frameCount !== right.frameCount) {
		issues.push(
			`video frame counts differ: stream ${left.index} has ${left.frameCount}, stream ${right.index} has ${right.frameCount}`,
		);
	}

	const comparison = compareTimelines(left, right);
	if (comparison.mismatchCount > 0) {
		issues.push(
			`video PTS differs at ${comparison.mismatchCount} presentation-order frame positions`,
		);
	}

	const incident = buildIncidentSummary({ streams: inspected, comparison }, []);
	return {
		passed: issues.length === 0,
		streams: inspected,
		comparison,
		incident,
		issues,
	};
}

function runProbe(args) {
	const result = spawnSync(FFPROBE, args, {
		encoding: "utf8",
		maxBuffer: 4 * 1024 * 1024,
		windowsHide: true,
	});
	if (result.error) throw result.error;
	if (result.status !== 0) {
		throw new Error(
			result.stderr.trim() || `ffprobe exited with ${result.status}`,
		);
	}
	return result.stdout;
}

function probeVideoStreams(input) {
	const output = runProbe([
		"-v",
		"error",
		"-show_entries",
		"stream=index,codec_type,codec_name,has_b_frames,time_base",
		"-of",
		"json",
		input,
	]);
	return JSON.parse(output).streams.filter(
		(stream) => stream.codec_type === "video",
	);
}

async function probePacketPts(input, videoStreams) {
	const ptsByStream = new Map(videoStreams.map((stream) => [stream.index, []]));
	const child = spawn(
		FFPROBE,
		[
			"-v",
			"error",
			"-select_streams",
			"v",
			"-show_packets",
			"-show_entries",
			"packet=stream_index,pts",
			"-of",
			"compact=p=0:nk=0",
			input,
		],
		{ stdio: ["ignore", "pipe", "pipe"], windowsHide: true },
	);
	let stderr = "";
	child.stderr.setEncoding("utf8");
	child.stderr.on("data", (chunk) => {
		stderr += chunk;
	});
	const completed = new Promise((accept, reject) => {
		child.once("error", reject);
		child.once("close", (code) => {
			if (code === 0) accept();
			else reject(new Error(stderr.trim() || `ffprobe exited with ${code}`));
		});
	});

	const lines = createInterface({ input: child.stdout });
	for await (const line of lines) {
		const fields = Object.fromEntries(
			line.split("|").map((field) => field.split("=", 2)),
		);
		const streamIndex = Number(fields.stream_index);
		const streamPts = ptsByStream.get(streamIndex);
		if (!streamPts) continue;
		streamPts.push(fields.pts === "N/A" ? null : BigInt(fields.pts));
	}
	await completed;
	return ptsByStream;
}
function probeCodecPictures(input, stream) {
	if (stream.codec_name !== "h264" || stream.has_b_frames !== 0) {
		return Promise.resolve({
			streamIndex: stream.index,
			status: "unsupported",
			reason: `requires H.264 without B-frames; found ${stream.codec_name} with has_b_frames=${stream.has_b_frames}`,
		});
	}
	return new Promise((accept, reject) => {
		const child = spawn(
			FFMPEG,
			[
				"-v",
				"verbose",
				"-i",
				input,
				"-map",
				`0:${stream.index}`,
				"-c",
				"copy",
				"-bsf:v",
				"trace_headers",
				"-f",
				"null",
				"-",
			],
			{ stdio: ["ignore", "ignore", "pipe"], windowsHide: true },
		);
		let buffered = "";
		let failure = "";
		let pendingPacket = null;
		let pocModulus;
		const pictures = [];
		child.stderr.setEncoding("utf8");
		child.stderr.on("data", (chunk) => {
			buffered += chunk;
			const lines = buffered.split(/\r?\n/);
			buffered = lines.pop() ?? "";
			for (const line of lines) {
				if (failure.length < 4096) failure += `${line}\n`;
				const packet = /Packet: .*?pts (-?\d+|N\/A)/.exec(line);
				if (packet) {
					pendingPacket = {
						packet: pictures.length,
						pts: packet[1] === "N/A" ? null : BigInt(packet[1]),
						key: line.includes(" key frame,"),
					};
					continue;
				}
				const log2Poc =
					/log2_max_pic_order_cnt_lsb_minus4\s+[01]+\s+=\s+(\d+)/.exec(line);
				if (log2Poc) pocModulus = 2 ** (Number(log2Poc[1]) + 4);
				const poc = /pic_order_cnt_lsb\s+[01]+\s+=\s+(\d+)/.exec(line);
				if (poc && pendingPacket) {
					pictures.push({ ...pendingPacket, poc: Number(poc[1]) });
					pendingPacket = null;
				}
			}
		});
		child.once("error", reject);
		child.once("close", (code) => {
			if (code !== 0) {
				reject(new Error(failure.trim() || `ffmpeg exited with ${code}`));
				return;
			}
			const analysis = analyzeCodecPictures(pictures, pocModulus);
			accept({
				streamIndex: stream.index,
				status: pictures.length > 0 ? "checked" : "unsupported",
				reason:
					pictures.length > 0
						? undefined
						: "trace_headers produced no H.264 picture order values",
				pictureCount: pictures.length,
				pocModulus,
				...analysis,
			});
		});
	});
}

function verifyDecode(input) {
	return new Promise((accept, reject) => {
		const child = spawn(
			FFMPEG,
			["-v", "error", "-xerror", "-i", input, "-map", "0:v", "-f", "null", "-"],
			{ stdio: ["ignore", "ignore", "pipe"], windowsHide: true },
		);
		let stderr = "";
		child.stderr.setEncoding("utf8");
		child.stderr.on("data", (chunk) => {
			if (stderr.length < 16_384) stderr += chunk;
		});
		child.once("error", reject);
		child.once("close", (code) => {
			const errors = stderr
				.split(/\r?\n/)
				.map((line) => line.trim())
				.filter(Boolean)
				.slice(0, MAX_EXAMPLES);
			accept({ clean: code === 0, exitCode: code, errors });
		});
	});
}

export async function checkFile(input) {
	const videoStreams = probeVideoStreams(input);
	const ptsByStream = await probePacketPts(input, videoStreams);
	const timelineReport = analyzeTimelines(
		videoStreams.map((stream) => ({
			index: stream.index,
			timeBaseText: stream.time_base,
			timeBase: parseTimeBase(stream.time_base),
			pts: ptsByStream.get(stream.index) ?? [],
		})),
	);
	const [codecDiagnostics, decode] = await Promise.all([
		Promise.all(
			videoStreams.map((stream) => probeCodecPictures(input, stream)),
		),
		verifyDecode(input),
	]);
	const incident = buildIncidentSummary(timelineReport, codecDiagnostics);
	return {
		...timelineReport,
		codecDiagnostics,
		decode,
		incident,
		verticalAxes: buildVerticalAxes(timelineReport, codecDiagnostics),
		dropOrigin: classifyDropOrigin(timelineReport, codecDiagnostics, decode),
	};
}

function pad(value, width) {
	return String(value).padStart(width);
}

function formatAxisCell(point) {
	const poc = point.poc === null ? "?" : point.poc;
	const pts = point.pts === null ? "N/A" : point.pts;
	return `POC ${pad(poc, 3)}  PTS ${pad(pts, 8)}`;
}

export function formatVerticalAxis(axis, streams) {
	const header = [
		"POC / PTS vertical axis (presentation frame order)",
		`frame | ${streams.map((stream) => `stream ${stream.index}`.padEnd(22)).join(" | ")}`,
		"-".repeat(9 + streams.length * 25),
	];
	const rows = [];
	for (let index = 0; index < axis.rows.length; index += 1) {
		const row = axis.rows[index];
		rows.push(
			`${pad(row.frame, 5)} | ${row.streams.map((point) => formatAxisCell(point).padEnd(22)).join(" | ")}`,
		);
		const next = axis.rows[index + 1];
		if (!next) continue;
		const markers = streams.map((stream) => {
			const codecGap = axis.codecGaps.find(
				(gap) =>
					gap.streamIndex === stream.index &&
					gap.fromPacket === row.frame &&
					gap.toPacket === next.frame,
			);
			const ptsGap = axis.ptsIntervals.find(
				(gap) =>
					gap.streamIndex === stream.index &&
					gap.fromFrame === row.frame &&
					gap.toFrame === next.frame,
			);
			if (!codecGap && !ptsGap) return "│".padStart(11).padEnd(22);
			const labels = [];
			if (codecGap)
				labels.push(
					`POC GAP: ${codecGap.missingPictures} missing (${codecGap.fromPoc}->${codecGap.toPoc})`,
				);
			if (ptsGap) labels.push(`PTS GAP: ${ptsGap.delta} ticks`);
			return labels.join("; ").padEnd(22);
		});
		rows.push(`      | ${markers.join(" | ")}`);
	}
	return [...header, ...rows].join("\n");
}

export function printReport(input, report) {
	console.log(`Input: ${input}`);
	console.log(`Video streams: ${report.streams.length}`);
	if (report.verticalAxes?.length > 0) {
		for (const [index, axis] of report.verticalAxes.entries()) {
			console.log(`\nAnomaly axis ${index + 1}/${report.verticalAxes.length}:`);
			console.log(formatVerticalAxis(axis, report.streams));
		}
	} else {
		console.log(
			"\nPOC / PTS vertical axis: no combined codec/timestamp gap found.",
		);
	}
	if (report.comparison) {
		console.log(
			`\nAlignment result: ${report.comparison.mismatchCount}/${Math.max(report.streams[0].frameCount, report.streams[1].frameCount)} frame positions differ; first mismatch ${report.comparison.firstMismatchFrame ?? "none"}, last mismatch ${report.comparison.lastMismatchFrame ?? "none"}.`,
		);
		if (report.comparison.mismatchContinuesToEnd) {
			console.log("The streams never realign after the first mismatch.");
		}
	}
	for (const stream of report.streams) {
		const incident = report.incident?.streams.find(
			(candidate) => candidate.index === stream.index,
		);
		console.log(
			`Stream ${stream.index}: ${stream.frameCount} frames; normal PTS step ${stream.expectedStep ?? "unknown"} ticks; ${incident?.largeGaps.length ?? 0} large PTS gap(s); ${incident?.smallCorrections.length ?? 0} small correction(s).`,
		);
	}
	console.log(
		`Software decode: ${report.decode?.clean ? "clean" : `failed (exit ${report.decode?.exitCode})`}`,
	);
	console.log(`Diagnosis: ${report.dropOrigin?.kind ?? "not-run"}`);
	if (report.dropOrigin) console.log(`  ${report.dropOrigin.summary}`);
	console.log(report.passed ? "PASS: dual-video PTS contract holds" : "FAIL:");
	for (const issue of report.issues) console.log(`- ${issue}`);
}

export async function main(args = process.argv.slice(2)) {
	if (args.length !== 1) {
		console.error("Usage: bun scripts/check-dual-video-pts.mjs <media-file>");
		return 2;
	}
	const input = resolve(args[0]);
	if (!existsSync(input)) {
		console.error(`Input file does not exist: ${input}`);
		return 2;
	}
	try {
		const report = await checkFile(input);
		printReport(input, report);
		return report.passed ? 0 : 1;
	} catch (error) {
		console.error(`Failed to inspect media: ${error.message}`);
		return 2;
	}
}

if (import.meta.main) process.exitCode = await main();
