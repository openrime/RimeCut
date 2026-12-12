import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

type Sensors = "none" | "imu" | "imu-and-gps";

function numbers(values: readonly number[], size: 2 | 4): Buffer {
	const data = Buffer.alloc(values.length * size);
	for (const [index, value] of values.entries()) {
		if (size === 2) data.writeInt16BE(value, index * size);
		else data.writeInt32BE(value, index * size);
	}
	return data;
}

// The existing GoPro parser reads these standard GPMF sample packets.
function klv(tag: string, type: string, size: number, data: Buffer): Buffer {
	const header = Buffer.alloc(8);
	header.write(tag, "ascii");
	header[4] = type === "" ? 0 : type.charCodeAt(0);
	header[5] = size;
	header.writeUInt16BE(data.length / size, 6);
	return Buffer.concat([
		header,
		data,
		Buffer.alloc((4 - (data.length % 4)) % 4),
	]);
}
function container(tag: string, children: readonly Buffer[]): Buffer {
	return klv(tag, "", 4, Buffer.concat(children));
}

function telemetryPacket(second: number, gps: boolean): Buffer {
	const count = 48;
	const gyro: number[] = [];
	const accel: number[] = [];
	for (let index = 0; index < count; index++) {
		const time = second + index / count;
		const speed = second < 1 ? 0 : Math.round(175 * Math.sin(time * 4));
		gyro.push(speed, Math.round(speed / 2), 0);
		accel.push(0, 0, 10);
	}
	const sampleCount = klv("TSMP", "L", 4, numbers([(second + 1) * count], 4));
	const streams = [
		container("STRM", [sampleCount, klv("GYRO", "s", 6, numbers(gyro, 2))]),
		container("STRM", [sampleCount, klv("ACCL", "s", 6, numbers(accel, 2))]),
	];
	if (gps) {
		const points: number[] = [];
		for (let index = 0; index < 8; index++) {
			const step = second * 8 + index;
			points.push(
				12_345_678 + Math.min(step, 16) * 550, // north first
				1_035_550_000 + Math.max(step - 16, 0) * 450, // then east
				160_000 + Math.max(step - 44, 0) * 4_000,
				4_000 + second * 5_000 + index * 300,
				0,
				1_000, // days since GPS9 epoch
				second * 1_000 + index * 125,
				100, // dilution of precision
				3, // 3D fix
			);
		}
		streams.push(container("STRM", [klv("GPS9", "l", 36, numbers(points, 4))]));
	}
	return container("DEVC", streams);
}

export function generateGaugeFixture(
	directory: string,
	sensors: Sensors,
): string {
	mkdirSync(directory, { recursive: true });
	const seconds = sensors === "imu-and-gps" ? 8 : 4;
	const name = `gauge-${sensors}.mp4`;
	const path = join(directory, name);
	const packets =
		sensors === "none"
			? []
			: Array.from({ length: seconds }, (_, second) =>
					telemetryPacket(second, sensors === "imu-and-gps"),
				);
	const input = [
		"-f",
		"lavfi",
		"-i",
		`color=c=0x303030:s=640x360:r=30:d=${seconds}`,
	];
	if (packets.length > 0) {
		const schedule = join(directory, `${name}.srt`);
		// mov_text provides one timestamped sample per second. Keep the sample
		// sizes intact while replacing the text with same-size GPMF bytes below.
		writeFileSync(
			schedule,
			packets
				.map((packet, second) =>
					[
						second + 1,
						`00:00:0${second},000 --> 00:00:0${second + 1},000`,
						"X".repeat(packet.length - 2),
						"",
						"",
					].join("\n"),
				)
				.join(""),
		);
		input.push("-i", schedule);
	}
	execFileSync(
		process.env.FFMPEG_PATH ?? "ffmpeg",
		[
			"-nostdin",
			"-hide_banner",
			"-loglevel",
			"error",
			"-y",
			...input,
			"-map",
			"0:v",
			"-c:v",
			"libx264",
			"-preset",
			"ultrafast",
			"-pix_fmt",
			"yuv420p",
			...(packets.length
				? [
						"-map",
						"1:s",
						"-c:s",
						"mov_text",
						"-metadata:s:s:0",
						"handler_name=GoPro MET",
					]
				: []),
			path,
		],
		{ windowsHide: true, timeout: 30000 },
	);
	if (packets.length === 0) return name;

	const probe = JSON.parse(
		execFileSync(
			process.env.FFPROBE_PATH ?? "ffprobe",
			[
				"-v",
				"error",
				"-select_streams",
				"s",
				"-show_packets",
				"-of",
				"json",
				path,
			],
			{ encoding: "utf8", windowsHide: true, timeout: 30000 },
		),
	) as {
		packets: { pos: string; size: string }[];
	};
	const samples = probe.packets.filter((sample) => Number(sample.size) > 2);
	if (samples.length !== packets.length)
		throw new Error("Unexpected GPMF fixture sample count");
	const mp4 = readFileSync(path);
	for (const [index, packet] of packets.entries()) {
		const sample = samples[index];
		if (Number(sample.size) !== packet.length)
			throw new Error(`Unexpected GPMF fixture sample size ${sample.size}`);
		packet.copy(mp4, Number(sample.pos));
	}
	const handler = mp4.indexOf("GoPro MET") - 16;
	const sampleEntry = mp4.indexOf("tx3g", handler);
	if (
		mp4.toString("ascii", handler - 12, handler - 8) !== "hdlr" ||
		mp4.toString("ascii", handler, handler + 4) !== "sbtl" ||
		sampleEntry < 0
	)
		throw new Error("Unexpected MP4 fixture track structure");
	mp4.write("meta", handler, "ascii");
	mp4.write("gpmd", sampleEntry, "ascii");
	writeFileSync(path, mp4);
	return name;
}
