import { expect, test } from "bun:test";
import {
	mkdtempSync,
	mkdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import {
	GYROFLOW_INTEGRATION_METHOD,
	gyroflowGcsvGyro,
	gyroflowGcsvScale,
	gyroflowImuRotation,
	gyroflowImuSettings,
	gyroflowInitialOffsetMs,
	gyroflowMotionTrack,
	gyroflowProject,
	gyroflowProjectForLens,
	gyroflowQuaternionMap,
	lensProfile,
	QUATERNION_MOUNTING_180,
	quaternionsToGyro,
	toGyroflowCalibration,
	videoMetadata,
	videoTracksMetadata,
} from "./export-gyroflow-materials.mjs";

test("writes IMU preroll as a Gyroflow render offset", () => {
	const outputDir = join(process.cwd(), ".tmp");
	const videoPath = join(outputDir, "clip.0.MP4");
	const gcsvPath = join(outputDir, "clip.gcsv");
	const calibrationData = {
		frame_readout_time: 11.8,
		frame_readout_direction: "TopToBottom",
	};
	const project = gyroflowProject({
		bitrate: 36,
		calibrationData,
		durationMs: 1000,
		fps: 30,
		gcsvPath,
		height: 2880,
		initialOffsetMs: -767.093,
		numFrames: 30,
		outputDir,
		stem: "clip",
		track: 0,
		videoPath,
		width: 2880,
	});

	expect(project.offsets).toEqual({ 0: -767.093 });
	expect(project.videofile).toBe(pathToFileURL(videoPath).href);
	expect(project.gyro_source.filepath).toBe(pathToFileURL(gcsvPath).href);
	expect(project.gyro_source.lpf).toBe(0);
	expect(project.stabilization.smoothing_params).toEqual([
		{ name: "smoothness", value: 1.0 },
		{ name: "smoothness_pitch", value: 0.5 },
		{ name: "smoothness_yaw", value: 0.5 },
		{ name: "smoothness_roll", value: 0.5 },
		{ name: "per_axis", value: 0.0 },
		{ name: "trim_range_only", value: 1.0 },
		{ name: "max_smoothness", value: 1.0 },
		{ name: "alpha_0_1s", value: 0.1 },
	]);
});

test("derives optional frame count and bitrate when ffprobe reports N/A", () => {
	expect(
		videoMetadata({
			r_frame_rate: "30000/1001",
			duration: "10.010000",
			nb_frames: "N/A",
			bit_rate: "N/A",
		}),
	).toEqual({
		fps: 30000 / 1001,
		durationMs: 10010,
		numFrames: 300,
		bitrate: 35,
	});
});

test("writes derived gyro as radians with matching GCSV scale", () => {
	const sample = { gyro: [90, -45, 0] };
	expect(gyroflowGcsvScale(true)).toBe(1);
	expect(gyroflowGcsvGyro(sample, true)).toEqual([
		Math.PI / 2,
		-Math.PI / 4,
		0,
	]);
	expect(gyroflowGcsvScale(false)).toBe(Math.PI / 180);
});

test("keeps each video track's own timing and dimensions", () => {
	const metadata = videoTracksMetadata([
		{
			r_frame_rate: "30/1",
			duration: "10",
			nb_frames: "300",
			bit_rate: "10000000",
			width: 3840,
			height: 1920,
		},
		{
			r_frame_rate: "24/1",
			duration: "12",
			nb_frames: "288",
			bit_rate: "8000000",
			width: 2880,
			height: 2880,
		},
	]);
	expect(metadata[0]).toEqual({
		fps: 30,
		durationMs: 10_000,
		numFrames: 300,
		bitrate: 10,
		width: 3840,
		height: 1920,
	});
	expect(metadata[1]).toEqual({
		fps: 24,
		durationMs: 12_000,
		numFrames: 288,
		bitrate: 8,
		width: 2880,
		height: 2880,
	});
});

test("wires OSV to a derived gyro sidecar", () => {
	const outputDir = join(process.cwd(), ".tmp");
	const videoPath = join(outputDir, "clip.osv.1.MP4");
	const gcsvPath = join(outputDir, "clip.osv.gcsv");
	const project = gyroflowProject({
		bitrate: 36,
		calibrationData: {
			frame_readout_time: 24,
			frame_readout_direction: "TopToBottom",
		},
		durationMs: 1000,
		fps: 30,
		height: 3840,
		initialOffsetMs: gyroflowInitialOffsetMs("osv", 401),
		integrationMethod: GYROFLOW_INTEGRATION_METHOD.GYRO_ONLY,
		motionPath: gcsvPath,
		numFrames: 30,
		outputDir,
		stem: "clip.osv",
		track: gyroflowMotionTrack("osv"),
		videoPath,
		width: 3840,
	});
	expect(project.gyro_source.filepath).toBe(pathToFileURL(gcsvPath).href);
	expect(project.gyro_source.integration_method).toBe(
		GYROFLOW_INTEGRATION_METHOD.GYRO_ONLY,
	);
	expect(gyroflowMotionTrack("osv")).toBe(1);
	expect(gyroflowMotionTrack("insv")).toBe(0);
	expect(gyroflowInitialOffsetMs("osv", 401)).toBe(0);
	expect(gyroflowInitialOffsetMs("insv", -767_093)).toBe(-767.093);
	expect(project.offsets).toEqual({ 0: 0 });
});

test("rotates the IMU 180° for the lens facing away from the motion track", () => {
	expect(gyroflowImuRotation("insv", 0)).toEqual([0, 0, 0]);
	expect(gyroflowImuRotation("insv", 1)).toEqual([0, 0, 180]);
	expect(gyroflowImuRotation("osv", 1)).toEqual([0, 0, 0]);
	expect(gyroflowImuRotation("osv", 0)).toEqual([0, 0, 180]);

	const project = (format, track) =>
		gyroflowProjectForLens({
			bitrate: 36,
			calibrationData: {
				frame_readout_time: 12,
				frame_readout_direction: "TopToBottom",
			},
			durationMs: 1000,
			format,
			fps: 30,
			lens: track,
			motionOriginUs: 0,
			motionPath: join(process.cwd(), ".tmp", `clip.${format}.gcsv`),
			motionTrack: gyroflowMotionTrack(format),
			numFrames: 30,
			outputDir: join(process.cwd(), ".tmp"),
			quaternions: [],
			stem: `clip.${format}`,
			useQuaternions: false,
			videoPath: join(process.cwd(), ".tmp", `clip.${format}.${track}.MP4`),
			width: 2880,
		});
	expect(project("insv", 0).gyro_source.rotation).toEqual([0, 0, 0]);
	expect(project("insv", 1).gyro_source.rotation).toEqual([0, 0, 180]);
	expect(project("insv", 1).gyro_source.acc_rotation).toEqual([0, 0, 180]);
	expect(project("osv", 0).gyro_source.rotation).toEqual([0, 0, 180]);
	expect(project("osv", 1).gyro_source.rotation).toEqual([0, 0, 0]);
	expect(project("insv", 0).gyro_source.imu_orientation).toBe("XYZ");
	expect(project("osv", 0).gyro_source.imu_orientation).toBe("XYZ");
});

test("preserves per-lens rotation for canonical telemetry IMU samples", () => {
	expect(gyroflowImuSettings("insv", 0, false)).toEqual({
		imuRotation: [0, 0, 0],
		imuOrientation: "XYZ",
	});
	expect(gyroflowImuSettings("insv", 1, false)).toEqual({
		imuRotation: [0, 0, 180],
		imuOrientation: "XYZ",
	});
	expect(gyroflowImuSettings("insv", 1, true)).toEqual({
		imuRotation: [0, 0, 0],
		imuOrientation: "XYZ",
	});
});

test("feeds container quaternions straight through in nalgebra order", () => {
	const project = (integrationMethod, quaternions) =>
		gyroflowProject({
			bitrate: 36,
			calibrationData: {
				frame_readout_time: 24,
				frame_readout_direction: "TopToBottom",
			},
			durationMs: 1000,
			fps: 30,
			height: 3840,
			initialOffsetMs: 0,
			integrationMethod,
			motionPath: join(process.cwd(), ".tmp", "clip.osv.gcsv"),
			numFrames: 30,
			outputDir: join(process.cwd(), ".tmp"),
			quaternions,
			rawImu: quaternions && [
				{ timestamp_ms: 0, gyro: [0, 0, 0], accl: [0, 0, 0], magn: null },
			],
			stem: "clip.osv",
			track: 1,
			videoPath: join(process.cwd(), ".tmp", "clip.osv.1.MP4"),
			width: 3840,
		});

	const gyroOnly = project(GYROFLOW_INTEGRATION_METHOD.GYRO_ONLY, undefined);
	expect(gyroOnly.gyro_source.integration_method).toBe(3);
	expect(gyroOnly.gyro_source.quaternions).toBeUndefined();
	expect(gyroOnly.gyro_source.raw_imu).toBeUndefined();

	const samples = [
		{ timestamp_us: -349, w: 0.5, x: 0.5, y: 0.5, z: 0.5 },
		{ timestamp_us: 4651, w: 1, x: 0, y: 0, z: 0 },
	];
	expect(gyroflowQuaternionMap(samples, -349)).toEqual({
		0: [0.5, 0.5, 0.5, 0.5],
		5000: [0, 0, 0, 1],
	});

	// The lens facing away rotates the stream by CONJUGATION, so a 180° Y
	// mounting flips the x and z components and leaves w and y alone.
	expect(
		gyroflowQuaternionMap(samples, -349, QUATERNION_MOUNTING_180.y),
	).toEqual({
		0: [-0.5, 0.5, -0.5, 0.5],
		5000: [0, 0, 0, 1],
	});

	const builtIn = project(
		GYROFLOW_INTEGRATION_METHOD.BUILT_IN_QUATERNIONS,
		gyroflowQuaternionMap(samples, -349),
	);
	expect(builtIn.gyro_source.integration_method).toBe(0);
	expect(builtIn.gyro_source.quaternions[5000]).toEqual([0, 0, 0, 1]);
	expect(builtIn.gyro_source.raw_imu).toHaveLength(1);
});

test("derives Gyroflow-axis degree-per-second gyro from wxyz quaternions", () => {
	const angle = (degrees) => (degrees * Math.PI) / 180;
	const aroundX = (timestamp_us, degrees) => ({
		timestamp_us,
		w: Math.cos(angle(degrees) / 2),
		x: Math.sin(angle(degrees) / 2),
		y: 0,
		z: 0,
	});
	const gyro = quaternionsToGyro([
		aroundX(0, 0),
		aroundX(500_000, 45),
		aroundX(1_000_000, 90),
	]);
	expect(gyro.map((sample) => sample.timestamp_us)).toEqual([
		0, 500_000, 1_000_000,
	]);
	for (const sample of gyro) {
		expect(sample.gyro[0]).toBeCloseTo(0, 10);
		expect(sample.gyro[1]).toBeCloseTo(-90, 10);
		expect(sample.gyro[2]).toBeCloseTo(0, 10);
	}
});

test("sorts quaternion timestamps and keeps the last duplicate", () => {
	const angle = (degrees) => (degrees * Math.PI) / 180;
	const aroundX = (timestamp_us, degrees) => ({
		timestamp_us,
		w: Math.cos(angle(degrees) / 2),
		x: Math.sin(angle(degrees) / 2),
		y: 0,
		z: 0,
	});
	const gyro = quaternionsToGyro([
		aroundX(1_000_000, 90),
		aroundX(0, 0),
		aroundX(500_000, 40),
		aroundX(500_000, 45),
	]);
	expect(gyro.map((sample) => sample.timestamp_us)).toEqual([
		0, 500_000, 1_000_000,
	]);
	for (const sample of gyro) expect(sample.gyro[1]).toBeCloseTo(-90, 10);
});

test("accepts the real OSV dump quaternion shape", () => {
	const samples = [
		{
			timestamp_us: 401,
			w: 0.712388135259971,
			x: 0.6958837735000998,
			y: -0.05827474663965404,
			z: -0.06966411997564137,
		},
		{
			timestamp_us: 1413,
			w: 0.7123922342434525,
			x: 0.6958790188655257,
			y: -0.058289009146392345,
			z: -0.06965766567736864,
		},
		{
			timestamp_us: 2424,
			w: 0.7123977314913645,
			x: 0.6958726871525869,
			y: -0.05830419308040291,
			z: -0.06965166085865349,
		},
	];
	const gyro = quaternionsToGyro(samples);
	expect(gyro).toHaveLength(3);
	expect(gyro[0].timestamp_us).toBe(401);
	expect(gyro[2].timestamp_us).toBe(2424);
	expect(gyro.every((sample) => sample.gyro.every(Number.isFinite))).toBe(true);
});

test("exports MEI, equidistant, and fitted Double Sphere lens models", () => {
	const calibration = {
		fx: 2326.131325301205,
		fy: 2326.44578313253,
		cx: 1441.3660714285716,
		cy: 1442.0892857142858,
		xi: 2,
		radialDistortion: [0.18764144, 2.04069996, -3.25636935, 0.25, 0.5],
		tangentialDistortion: [0, 0],
		calibWidth: 2880,
		calibHeight: 2880,
	};
	const mei = toGyroflowCalibration(calibration, "mei");
	expect(mei.fx).toBeCloseTo(calibration.fx / 3, 10);
	expect(mei.maxFitErrorPx).toBeLessThan(1);

	const equidistant = toGyroflowCalibration(calibration, "equidistant");
	expect(equidistant.fx).toBe(calibration.fx);
	expect(equidistant.radialDistortion).toEqual([
		0.18764144, 2.04069996, -3.25636935, 0.25,
	]);

	const doubleSphere = toGyroflowCalibration(
		{
			...calibration,
			fx: 969.9548811135786,
			fy: 969.9548811135786,
			xi: 4.543024355005175e-9,
			alpha: 0.7072237301583867,
			radialDistortion: [],
		},
		"double-sphere",
	);
	expect(doubleSphere.fx).toBeCloseTo(969.95487670705, 8);
	expect(doubleSphere.radialDistortion).toHaveLength(4);
	expect(doubleSphere.radialDistortion[0]).toBeCloseTo(
		-0.020314030604203948,
		10,
	);
	expect(doubleSphere.maxFitErrorPx).toBeLessThan(0.02);
	const profile = lensProfile({
		calibration: mei,
		cameraBrand: "Insta360",
		cameraModel: "X5",
		fps: 30,
		height: 2880,
		initialOffsetSeconds: -0.767,
		lens: "front",
		projectionModel: "mei",
		readoutDirection: "TopToBottom",
		readoutMs: 11.8,
		source: "clip.insv metadata",
		sourceCalibration: calibration,
		width: 2880,
	});
	expect(profile.rimecut_source).toBe("clip.insv metadata");
	expect(profile.rimecut_projection_model).toBe("mei");
	expect(profile.rimecut_source_intrinsics).toEqual(calibration);
	expect(profile.fisheye_params.camera_matrix[0][0]).toBe(mei.fx);
});

test("rejects singular Double Sphere calibration fits", () => {
	const theta = ((300 / 500) * 100 * Math.PI) / 180;
	const calibration = {
		fx: 1000,
		fy: 1000,
		cx: 0,
		cy: 0,
		xi: -Math.cos(theta),
		alpha: 0,
		radialDistortion: [],
		tangentialDistortion: [0, 0],
		calibWidth: 1000,
		calibHeight: 1000,
	};

	expect(() => toGyroflowCalibration(calibration, "double-sphere")).toThrow(
		/finite|invalid|singular/i,
	);
});

test("rejects non-finite scaled Double Sphere focal lengths", () => {
	expect(() =>
		toGyroflowCalibration(
			{
				fx: 1000,
				fy: Number.MAX_VALUE,
				cx: 0,
				cy: 0,
				xi: -1 + Number.EPSILON,
				alpha: 0.5,
				radialDistortion: [],
				tangentialDistortion: [0, 0],
				calibWidth: 1000,
				calibHeight: 1000,
			},
			"double-sphere",
		),
	).toThrow(/focal|valid/i);
});

test("rejects non-finite Double Sphere source intrinsics", () => {
	const calibration = {
		fx: 1000,
		fy: 1000,
		cx: 0,
		cy: 0,
		xi: 0,
		alpha: 0.5,
		radialDistortion: [],
		tangentialDistortion: [0, 0],
		calibWidth: 1000,
		calibHeight: 1000,
	};
	for (const field of ["fx", "fy", "cx", "cy", "xi", "alpha"]) {
		expect(() =>
			toGyroflowCalibration(
				{ ...calibration, [field]: Number.NaN },
				"double-sphere",
			),
		).toThrow(/valid|finite/i);
	}
});

test("rejects Double Sphere fits above the one-pixel error gate", () => {
	expect(() =>
		toGyroflowCalibration(
			{
				fx: 1000,
				fy: 1000,
				cx: 0,
				cy: 0,
				xi: -0.5,
				alpha: 0.5,
				radialDistortion: [],
				tangentialDistortion: [0, 0],
				calibWidth: 1000,
				calibHeight: 1000,
			},
			"double-sphere",
		),
	).toThrow(/conversion error is [1-9]/i);
});

test("rejects out-of-domain Double Sphere parameters", () => {
	const calibration = {
		fx: 1000,
		fy: 1000,
		cx: 0,
		cy: 0,
		xi: 0,
		alpha: 0.5,
		radialDistortion: [],
		tangentialDistortion: [0, 0],
		calibWidth: 1000,
		calibHeight: 1000,
	};
	for (const overrides of [
		{ fx: 0 },
		{ fy: -1 },
		{ alpha: -Number.EPSILON },
		{ alpha: 1 + Number.EPSILON },
	]) {
		expect(() =>
			toGyroflowCalibration({ ...calibration, ...overrides }, "double-sphere"),
		).toThrow(/valid|positive|alpha/i);
	}
});

test("applies the Double Sphere error gate to both focal axes", () => {
	expect(() =>
		toGyroflowCalibration(
			{
				fx: 1000,
				fy: 100000,
				cx: 0,
				cy: 0,
				xi: 0,
				alpha: 0.5,
				radialDistortion: [],
				tangentialDistortion: [0, 0],
				calibWidth: 1000,
				calibHeight: 1000,
			},
			"double-sphere",
		),
	).toThrow(/conversion error is [1-9]/i);
});

test
	.skipIf(!Bun.which("cargo") || !Bun.which("ffmpeg") || !Bun.which("ffprobe"))
	.each(["insv", "rimv"])(
	"exports %s as raw IMU integration after a cold build into a custom Cargo target directory",
	async (format) => {
		const root = mkdtempSync(join(tmpdir(), "gyroflow cold build "));
		const run = (args, options = {}) => {
			const result = Bun.spawnSync(args, {
				cwd: root,
				stdout: "pipe",
				stderr: "pipe",
				...options,
			});
			if (result.exitCode !== 0) {
				throw new Error(new TextDecoder().decode(result.stderr));
			}
		};
		try {
			mkdirSync(join(root, "src"));
			mkdirSync(join(root, ".cargo"));
			writeFileSync(
				join(root, "Cargo.toml"),
				'[package]\nname = "telemetry-fixture"\nversion = "0.1.0"\nedition = "2021"\n',
			);
			writeFileSync(
				join(root, ".cargo", "config.toml"),
				'[build]\ntarget-dir = ".cargo-targets/default"\n',
			);
			writeFileSync(
				join(root, "src", "main.rs"),
				'fn main() { print!("{}", include_str!("../telemetry.json")); }',
			);
			const calibration = {
				fx: 32,
				fy: 32,
				cx: 32,
				cy: 32,
				radialDistortion: [0, 0, 0, 0],
				calibWidth: 64,
				calibHeight: 64,
			};
			writeFileSync(
				join(root, "telemetry.json"),
				JSON.stringify({
					cameraBrand: "Fixture",
					cameraModel: "Dual lens",
					dualLensCalibration: {
						projectionModel: "equidistant",
						primary: calibration,
						secondary: calibration,
					},
					imu: [
						{ timestamp_us: 1000, gyro: [1, 2, 3], accel: [0, 0, 9.80665] },
						{ timestamp_us: 501000, gyro: [4, 5, 6], accel: [0, 0, 9.80665] },
					],
					quaternions: [
						{ timestamp_us: 1000, w: 1, x: 0, y: 0, z: 0 },
						{ timestamp_us: 501000, w: 0, x: 1, y: 0, z: 0 },
					],
				}),
			);
			const input = join(root, `dual lens.${format}`);
			run([
				"ffmpeg",
				"-v",
				"error",
				"-f",
				"lavfi",
				"-i",
				"color=size=64x64:rate=2:duration=1",
				"-map",
				"0:v",
				"-map",
				"0:v",
				"-c:v",
				"mpeg4",
				"-f",
				"mp4",
				input,
			]);
			const exporter = pathToFileURL(
				join(import.meta.dir, "export-gyroflow-materials.mjs"),
			).href;
			writeFileSync(
				join(root, "convert.mjs"),
				`
				import { dumpBinary, exportGyroflowMaterials } from ${JSON.stringify(exporter)};
				await exportGyroflowMaterials([${JSON.stringify(input)}], {
					${format}: {
						binary: dumpBinary(process.cwd(), "telemetry-fixture"),
						workspaceRoot: process.cwd(),
						cargoPackage: "telemetry-fixture",
						cargoBinary: "telemetry-fixture",
					},
				});
			`,
			);
			run([process.execPath, join(root, "convert.mjs")], {
				env: { ...process.env, CARGO_TARGET_DIR: join(root, "custom target") },
			});
			const motionPath = join(root, `dual lens.${format}.gcsv`);
			const originMs = format === "rimv" ? 0 : 1;
			expect(readFileSync(motionPath, "utf8")).toContain(
				`${501000 - originMs * 1000},4,5,6,0,0,9.80665`,
			);
			for (const lens of [0, 1]) {
				const project = JSON.parse(
					readFileSync(
						join(root, `dual lens.${format}.${lens}.rimecut.gyroflow`),
						"utf8",
					),
				);
				expect(project.videofile).toBe(
					pathToFileURL(join(root, `dual lens.${format}.${lens}.MP4`)).href,
				);
				expect(project.gyro_source.filepath).toBe(
					pathToFileURL(motionPath).href,
				);
				expect(project.offsets).toEqual({ 0: originMs });
				expect(project.gyro_source.integration_method).toBe(2);
				expect(project.gyro_source.quaternions).toBeUndefined();
				expect(project.gyro_source.raw_imu).toEqual([
					{
						timestamp_ms: 1 - originMs,
						gyro: [1, 2, 3],
						accl: [0, 0, 9.80665],
						magn: null,
					},
					{
						timestamp_ms: 501 - originMs,
						gyro: [4, 5, 6],
						accl: [0, 0, 9.80665],
						magn: null,
					},
				]);
				expect(project.gyro_source.rotation).toEqual(
					lens === 0 ? [0, 0, 0] : [0, 0, 180],
				);
				expect(project.video_info).toMatchObject({
					width: 64,
					height: 64,
					num_frames: 2,
					fps: 2,
				});
				expect(project.calibration_data.fisheye_params.camera_matrix).toEqual([
					[32, 0, 32],
					[0, 32, 32],
					[0, 0, 1],
				]);
			}
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	},
	60_000,
);
