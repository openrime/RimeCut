import { existsSync } from "node:fs";
import { basename, dirname, extname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const publicHostRoot = resolve(process.env.RIMECUT_HOST_DIR ?? repoRoot);
export function dumpBinary(workspaceRoot, name) {
	const binaryName = process.platform === "win32" ? `${name}.exe` : name;
	const candidates = [
		join(workspaceRoot, ".cargo-targets", "release", binaryName),
		join(workspaceRoot, ".cargo-targets", "default", "release", binaryName),
		join(workspaceRoot, "target", "release", binaryName),
	];
	for (const candidate of candidates) {
		if (existsSync(candidate)) return candidate;
	}
	return existsSync(join(workspaceRoot, ".cargo-targets")) ||
		existsSync(join(workspaceRoot, ".cargo", "config.toml"))
		? candidates[0]
		: candidates[2];
}

const publicTelemetryDump = {
	binary: dumpBinary(publicHostRoot, "media_telemetry_dump"),
	workspaceRoot: publicHostRoot,
	cargoPackage: "media-telemetry-parser",
	cargoBinary: "media_telemetry_dump",
};
const telemetryDumpBinaries = {
	insv: publicTelemetryDump,
	osv: publicTelemetryDump,
};

// Gyroflow 1.6.x core/gyro_source/mod.rs:526-552:
// 0 = use the container's own quaternions, VQF = 2, SimpleGyro = 3.
export const GYROFLOW_INTEGRATION_METHOD = {
	BUILT_IN_QUATERNIONS: 0,
	VQF: 2,
	GYRO_ONLY: 3,
};

export function gyroflowMotionTrack(format) {
	return format === "osv" ? 1 : 0;
}

/**
 * IMU-to-lens mounting rotation for a Gyroflow single-track project.
 *
 * The motion track is the camera the IMU is aligned with (`.insv`:
 * track 0, `.osv`: track 1). The other lens looks the opposite way, so its
 * project must rotate the shared IMU stream 180° about the vertical axis.
 * Gyroflow reads `gyro_source.rotation` as `[pitch, roll, yaw]` degrees.
 */
export function gyroflowImuRotation(format, track) {
	return track === gyroflowMotionTrack(format) ? [0, 0, 0] : [0, 0, 180];
}

export function gyroflowImuSettings(format, track, useQuaternions) {
	return {
		imuRotation: useQuaternions
			? [0, 0, 0]
			: gyroflowImuRotation(format, track),
		imuOrientation: "XYZ",
	};
}

/**
 * Gyroflow's built-in-quaternion mode (`integration_method: 0`,
 * `core/gyro_source/mod.rs:526-545`) consumes the fused orientation as-is
 * instead of re-integrating a differentiated gyro, so containers that ship
 * quaternions keep their absolute attitude.
 *
 * Keys are gyro-clock microseconds rebased to the motion origin, matching the
 * gcsv timestamps. Values are nalgebra coordinate order `[x, y, z, w]`, which
 * is what the project loader feeds to `Quaternion::from_vector`
 * (`core/lib.rs:1441`; `as_vector()[3]` is w — see `gyro_export.rs:200`).
 *
 * `mounting` re-expresses the stream in a rotated body frame by CONJUGATION
 * (`q' = R·q·R⁻¹`), the operation `gyroflow.proto`'s `quats_rotation` defines.
 * Left-multiplication alone (Gyroflow's `gyro_source.rotation` in quaternion
 * mode) is not equivalent, and right-multiplication alone cancels out of the
 * `q_smoothed · q_orig⁻¹` correction entirely.
 */
export function gyroflowQuaternionMap(quaternions, motionOriginUs, mounting) {
	const inverse = mounting && [
		mounting[0],
		-mounting[1],
		-mounting[2],
		-mounting[3],
	];
	const map = {};
	for (const sample of quaternions) {
		const q = mounting
			? multiplyQuaternion(
					multiplyQuaternion(mounting, [
						sample.w,
						sample.x,
						sample.y,
						sample.z,
					]),
					inverse,
				)
			: [sample.w, sample.x, sample.y, sample.z];
		map[Math.round(sample.timestamp_us - motionOriginUs)] = [
			q[1],
			q[2],
			q[3],
			q[0],
		];
	}
	return map;
}

/** Hamilton product `a · b`, both `[w, x, y, z]`. */
export function multiplyQuaternion(a, b) {
	return [
		a[0] * b[0] - a[1] * b[1] - a[2] * b[2] - a[3] * b[3],
		a[0] * b[1] + a[1] * b[0] + a[2] * b[3] - a[3] * b[2],
		a[0] * b[2] - a[1] * b[3] + a[2] * b[0] + a[3] * b[1],
		a[0] * b[3] + a[1] * b[2] - a[2] * b[1] + a[3] * b[0],
	];
}

/**
 * 180° body-frame mounting rotations, Hamilton `[w, x, y, z]`.
 *
 * `y` is the measured one for the lens facing away from the motion track:
 * on OSV it drives the secondary render to inter-frame MAE 11.373 (source
 * 12.414), while `x` gives 21.758 and `z` 19.203 — both worse than not
 * stabilizing at all. See `analysis/quat-mode-probe.json`.
 */
export const QUATERNION_MOUNTING_180 = {
	x: [0, 1, 0, 0],
	y: [0, 0, 1, 0],
	z: [0, 0, 0, 1],
};

export function gyroflowInitialOffsetMs(format, motionOriginUs) {
	return format === "osv" ? 0 : motionOriginUs / 1000;
}

export function formatFor(input, formats = telemetryDumpBinaries) {
	const format = extname(input).slice(1).toLowerCase();
	if (!Object.hasOwn(formats, format)) {
		throw new Error(
			`Unsupported format: .${format}; expected ${Object.keys(formats)
				.map((ext) => `.${ext}`)
				.join(", ")}`,
		);
	}
	return format;
}

export function telemetryDumpBinary(input, formats = telemetryDumpBinaries) {
	return formats[formatFor(input, formats)].binary;
}

function run(command, args, options = {}) {
	const result = Bun.spawnSync([command, ...args], {
		cwd: options.cwd,
		stdout: options.capture ? "pipe" : "inherit",
		stderr: options.capture ? "pipe" : "inherit",
	});
	if (result.exitCode !== 0) {
		const detail = options.capture
			? new TextDecoder().decode(result.stderr).trim()
			: "";
		throw new Error(
			`${command} failed with exit code ${result.exitCode}${detail ? `: ${detail}` : ""}`,
		);
	}
	return options.capture ? new TextDecoder().decode(result.stdout) : "";
}

function fitKb4(radiusRatioAtTheta) {
	const matrix = Array.from({ length: 4 }, () => Array(4).fill(0));
	const vector = Array(4).fill(0);
	for (let sample = 1; sample <= 500; sample++) {
		const theta = ((sample / 500) * 100 * Math.PI) / 180;
		const ratio = radiusRatioAtTheta(theta);
		if (!Number.isFinite(ratio)) throw new Error("Invalid lens fit radius");
		const target = ratio - 1;
		const row = [theta ** 2, theta ** 4, theta ** 6, theta ** 8];
		for (let i = 0; i < 4; i++) {
			vector[i] += theta * row[i] * target;
			for (let j = 0; j < 4; j++) {
				matrix[i][j] += theta * row[i] * row[j];
			}
		}
	}
	for (let column = 0; column < 4; column++) {
		let pivot = column;
		for (let row = column + 1; row < 4; row++) {
			if (Math.abs(matrix[row][column]) > Math.abs(matrix[pivot][column])) {
				pivot = row;
			}
		}
		const scale = matrix[pivot][column];
		if (!Number.isFinite(scale) || Math.abs(scale) < Number.EPSILON) {
			throw new Error("Singular lens fit matrix");
		}
		[matrix[column], matrix[pivot]] = [matrix[pivot], matrix[column]];
		[vector[column], vector[pivot]] = [vector[pivot], vector[column]];
		for (let item = column; item < 4; item++) matrix[column][item] /= scale;
		vector[column] /= scale;
		for (let row = 0; row < 4; row++) {
			if (row === column) continue;
			const factor = matrix[row][column];
			for (let item = column; item < 4; item++) {
				matrix[row][item] -= factor * matrix[column][item];
			}
			vector[row] -= factor * vector[column];
		}
	}
	if (!vector.every(Number.isFinite))
		throw new Error("Invalid lens fit coefficients");
	return vector;
}

export function toGyroflowFisheye(calibration) {
	if (!(calibration.xi > 0) || calibration.radialDistortion.length < 3) {
		throw new Error("Expected an Insta360 MEI calibration");
	}
	const vector = fitKb4((theta) => {
		const rho = Math.sin(theta) / (Math.cos(theta) + calibration.xi);
		const r2 = rho * rho;
		const distorted =
			rho *
			(1 +
				calibration.radialDistortion[0] * r2 +
				calibration.radialDistortion[1] * r2 ** 2 +
				calibration.radialDistortion[2] * r2 ** 3);
		return (distorted * (1 + calibration.xi)) / theta;
	});
	let maxFitErrorPx = 0;
	for (let sample = 1; sample <= 1000; sample++) {
		const theta = ((sample / 1000) * 100 * Math.PI) / 180;
		const rho = Math.sin(theta) / (Math.cos(theta) + calibration.xi);
		const r2 = rho * rho;
		const sourceRadius =
			calibration.fx *
			rho *
			(1 +
				calibration.radialDistortion[0] * r2 +
				calibration.radialDistortion[1] * r2 ** 2 +
				calibration.radialDistortion[2] * r2 ** 3);
		const convertedRadius =
			(calibration.fx / (1 + calibration.xi)) *
			theta *
			(1 +
				vector[0] * theta ** 2 +
				vector[1] * theta ** 4 +
				vector[2] * theta ** 6 +
				vector[3] * theta ** 8);
		maxFitErrorPx = Math.max(
			maxFitErrorPx,
			Math.abs(sourceRadius - convertedRadius),
		);
	}
	if (maxFitErrorPx > 1) {
		throw new Error(
			`MEI lens conversion error is ${maxFitErrorPx.toFixed(2)} px`,
		);
	}
	return {
		...calibration,
		fx: calibration.fx / (1 + calibration.xi),
		fy: calibration.fy / (1 + calibration.xi),
		radialDistortion: vector,
		maxFitErrorPx,
	};
}

export function toGyroflowCalibration(calibration, projectionModel) {
	if (projectionModel === "mei") return toGyroflowFisheye(calibration);
	if (projectionModel === "equidistant") {
		return {
			...calibration,
			radialDistortion: [0, 1, 2, 3].map(
				(i) => calibration.radialDistortion[i] ?? 0,
			),
			maxFitErrorPx: 0,
		};
	}
	if (projectionModel === "double-sphere") {
		if (
			![
				calibration.fx,
				calibration.fy,
				calibration.cx,
				calibration.cy,
				calibration.xi,
				calibration.alpha,
			].every(Number.isFinite) ||
			!(calibration.fx > 0) ||
			!(calibration.fy > 0) ||
			calibration.alpha < 0 ||
			calibration.alpha > 1
		) {
			throw new Error(
				"Expected valid positive Double Sphere intrinsics and alpha in [0, 1]",
			);
		}
		const denominator = 1 + calibration.xi;
		if (!(denominator > 0)) {
			throw new Error("Expected a valid Double Sphere calibration");
		}
		const focal = calibration.fx / denominator;
		const focalY = calibration.fy / denominator;
		if (!Number.isFinite(focal) || !Number.isFinite(focalY)) {
			throw new Error("Invalid Double Sphere focal lengths");
		}
		const radialDistortion = fitKb4((theta) => {
			const sinTheta = Math.sin(theta);
			const shiftedCos = calibration.xi + Math.cos(theta);
			const distance = Math.hypot(sinTheta, shiftedCos);
			const projectionDenominator =
				calibration.alpha * distance + (1 - calibration.alpha) * shiftedCos;
			if (
				!Number.isFinite(projectionDenominator) ||
				Math.abs(projectionDenominator) < Number.EPSILON
			) {
				throw new Error("Singular Double Sphere calibration");
			}
			const radius = sinTheta / projectionDenominator;
			return (radius * denominator) / theta;
		});
		let maxFitErrorPx = 0;
		for (let sample = 1; sample <= 1000; sample++) {
			const theta = ((sample / 1000) * 100 * Math.PI) / 180;
			const sinTheta = Math.sin(theta);
			const shiftedCos = calibration.xi + Math.cos(theta);
			const projectionDenominator =
				calibration.alpha * Math.hypot(sinTheta, shiftedCos) +
				(1 - calibration.alpha) * shiftedCos;
			if (
				!Number.isFinite(projectionDenominator) ||
				Math.abs(projectionDenominator) < Number.EPSILON
			) {
				throw new Error("Singular Double Sphere calibration");
			}
			const sourceRadius =
				(Math.max(calibration.fx, calibration.fy) * sinTheta) /
				projectionDenominator;
			const convertedRadius =
				Math.max(focal, focalY) *
				theta *
				(1 +
					radialDistortion[0] * theta ** 2 +
					radialDistortion[1] * theta ** 4 +
					radialDistortion[2] * theta ** 6 +
					radialDistortion[3] * theta ** 8);
			if (!Number.isFinite(sourceRadius) || !Number.isFinite(convertedRadius)) {
				throw new Error("Invalid Double Sphere lens fit");
			}
			maxFitErrorPx = Math.max(
				maxFitErrorPx,
				Math.abs(sourceRadius - convertedRadius),
			);
		}
		if (!Number.isFinite(maxFitErrorPx) || maxFitErrorPx > 1) {
			throw new Error(
				`Double Sphere lens conversion error is ${Number.isFinite(maxFitErrorPx) ? maxFitErrorPx.toFixed(2) : "non-finite"} px`,
			);
		}
		return {
			...calibration,
			fx: focal,
			fy: focalY,
			radialDistortion,
			maxFitErrorPx,
		};
	}
	throw new Error(`Unsupported projection model: ${projectionModel}`);
}

function readoutDirection(direction) {
	return (
		{
			"top-to-bottom": "TopToBottom",
			"bottom-to-top": "BottomToTop",
			"left-to-right": "LeftToRight",
			"right-to-left": "RightToLeft",
		}[direction] ?? "TopToBottom"
	);
}

function readoutDirectionCode(direction) {
	return (
		{
			"top-to-bottom": 0,
			"bottom-to-top": 1,
			"right-to-left": 2,
			"left-to-right": 3,
		}[direction] ?? 0
	);
}

export function gyroflowGcsvScale(derivedGyro) {
	return derivedGyro ? 1 : Math.PI / 180;
}

export function gyroflowGcsvGyro(sample, derivedGyro) {
	return derivedGyro
		? sample.gyro.map((value) => value * (Math.PI / 180))
		: sample.gyro;
}

export function quaternionsToGyro(quaternions) {
	if (quaternions.length < 2) {
		throw new Error("At least two quaternion samples are required");
	}
	const normalized = quaternions.map((sample, i) => {
		if (
			!sample ||
			![sample.timestamp_us, sample.w, sample.x, sample.y, sample.z].every(
				Number.isFinite,
			)
		) {
			throw new Error(
				`Quaternion sample ${i} must be { timestamp_us, w, x, y, z } numbers`,
			);
		}
		const norm = Math.hypot(sample.w, sample.x, sample.y, sample.z);
		if (!(norm > 0)) throw new Error(`Quaternion sample ${i} is zero-length`);
		return {
			timestamp_us: sample.timestamp_us,
			q: [sample.w / norm, sample.x / norm, sample.y / norm, sample.z / norm],
		};
	});
	const reordered = normalized.some(
		(sample, i) =>
			i > 0 && sample.timestamp_us < normalized[i - 1].timestamp_us,
	);
	normalized.sort((a, b) => a.timestamp_us - b.timestamp_us);
	const ordered = normalized.filter(
		(sample, i) =>
			i === normalized.length - 1 ||
			sample.timestamp_us < normalized[i + 1].timestamp_us,
	);
	if (ordered.length < 2)
		throw new Error("Quaternion timestamps are not usable");
	const intervalsUs = ordered
		.slice(1)
		.map((sample, i) => sample.timestamp_us - ordered[i].timestamp_us);
	const minDtUs = Math.min(...intervalsUs);
	const maxDtUs = Math.max(...intervalsUs);
	if (minDtUs < 1) {
		throw new Error(
			`Quaternion sample intervals are invalid: min=${minDtUs}us`,
		);
	}
	const sortedIntervals = intervalsUs.toSorted((a, b) => a - b);
	const medianDtUs = sortedIntervals[Math.floor(sortedIntervals.length / 2)];
	if (maxDtUs > medianDtUs * 10) {
		console.warn(
			`Quaternion telemetry gap: median_dt_us=${medianDtUs}, max_dt_us=${maxDtUs}`,
		);
	}
	if (reordered || ordered.length !== normalized.length) {
		console.warn(
			`Canonicalized quaternion timestamps: reordered=${reordered}, duplicate_count=${normalized.length - ordered.length}, min_dt_us=${minDtUs}, max_dt_us=${maxDtUs}`,
		);
	}
	const deltaGyro = (from, to) => {
		const [aw, ax, ay, az] = from.q;
		const [bw, bx, by, bz] = to.q;
		let dw = aw * bw + ax * bx + ay * by + az * bz;
		let dx = aw * bx - ax * bw - ay * bz + az * by;
		let dy = aw * by + ax * bz - ay * bw - az * bx;
		let dz = aw * bz - ax * by + ay * bx - az * bw;
		if (dw < 0) [dw, dx, dy, dz] = [-dw, -dx, -dy, -dz];
		const length = Math.hypot(dx, dy, dz);
		const dt = (to.timestamp_us - from.timestamp_us) / 1_000_000;
		if (length < 1e-12) return [0, 0, 0];
		const scale =
			((2 * Math.atan2(length, Math.max(-1, Math.min(1, dw)))) / length / dt) *
			(180 / Math.PI);
		// Gyroflow's SimpleGyro remaps input XYZ to (-Y, X, Z).
		return [dy * scale, -dx * scale, dz * scale];
	};
	return ordered.map((sample, i) => {
		const from = ordered[Math.max(0, i - 1)];
		const to = ordered[Math.min(ordered.length - 1, i + 1)];
		return { timestamp_us: sample.timestamp_us, gyro: deltaGyro(from, to) };
	});
}

export function lensProfile({
	calibration,
	cameraBrand,
	cameraModel,
	fps,
	height,
	initialOffsetSeconds,
	lens,
	projectionModel,
	readoutDirection,
	readoutMs,
	source,
	sourceCalibration,
	width,
}) {
	return {
		name: `${cameraBrand}_${cameraModel}_${lens}_raw_${width}x${height}-${fps.toFixed(2)}fps`,
		note:
			projectionModel === "equidistant"
				? `Per-clip ${cameraBrand} ${cameraModel} equidistant calibration exported as OpenCV fisheye with source k1-k4`
				: `Per-clip ${cameraBrand} ${cameraModel} ${projectionModel} calibration exported to Gyroflow OpenCV fisheye (FOV-compatible approximation; fit error ${calibration.maxFitErrorPx.toFixed(2)} px)`,
		calibrated_by: `${cameraBrand} metadata converted by RimeCut`,
		rimecut_source: source,
		rimecut_projection_model: projectionModel,
		rimecut_source_intrinsics: sourceCalibration,
		camera_brand: cameraBrand,
		camera_model: cameraModel,
		lens_model: lens,
		camera_setting: `raw fisheye ${width}x${height} ${fps.toFixed(2)}fps`,
		calib_dimension: { w: calibration.calibWidth, h: calibration.calibHeight },
		orig_dimension: { w: width, h: height },
		output_dimension: { w: width, h: height },
		frame_readout_time: readoutMs,
		frame_readout_direction: readoutDirection,
		gyro_lpf: 0,
		input_horizontal_stretch: 1,
		input_vertical_stretch: 1,
		num_images: 0,
		fps,
		crop: null,
		official: false,
		asymmetrical: false,
		fisheye_params: {
			RMS_error: 0,
			camera_matrix: [
				[calibration.fx, 0, calibration.cx],
				[0, calibration.fy, calibration.cy],
				[0, 0, 1],
			],
			distortion_coeffs: calibration.radialDistortion,
			radial_distortion_limit: null,
		},
		identifier: "",
		calibrator_version: "1.6.3",
		date: new Date().toISOString().slice(0, 10),
		compatible_settings: [],
		sync_settings: {
			initial_offset: initialOffsetSeconds,
			initial_offset_inv: false,
			search_size: 0.3,
			max_sync_points: 5,
			every_nth_frame: 1,
			time_per_syncpoint: 0.5,
			do_autosync: false,
		},
		distortion_model: "opencv_fisheye",
		digital_lens: null,
		digital_lens_params: null,
		interpolations: null,
		focal_length: null,
		crop_factor: null,
		global_shutter: false,
	};
}

export function gyroflowProject({
	bitrate,
	calibrationData,
	durationMs,
	fps,
	gcsvPath,
	height,
	imuRotation = [0, 0, 0],
	imuOrientation = "XYZ",
	initialOffsetMs,
	integrationMethod = GYROFLOW_INTEGRATION_METHOD.VQF,
	quaternions,
	rawImu,
	motionPath = gcsvPath,
	numFrames,
	outputDir,
	stem,
	track,
	videoPath,
	width,
}) {
	const videoUrl = pathToFileURL(videoPath).href;
	return {
		title: "Gyroflow data file",
		version: 3,
		app_version: "1.6.3",
		videofile: videoUrl,
		calibration_data: calibrationData,
		video_info: {
			width,
			height,
			rotation: 0,
			num_frames: numFrames,
			fps,
			duration_ms: durationMs,
			fps_scale: null,
			vfr_fps: fps,
			vfr_duration_ms: durationMs,
			created_at: null,
		},
		gyro_source: {
			filepath: pathToFileURL(motionPath).href,
			lpf: 0,
			mf: 0,
			rotation: imuRotation,
			acc_rotation: imuRotation,
			imu_orientation: imuOrientation,
			gyro_bias: null,
			integration_method: integrationMethod,
			// Embedded raw IMU is loaded without reparsing the GCSV sidecar.
			...(rawImu ? { raw_imu: rawImu } : {}),
			...(quaternions ? { quaternions } : {}),
		},
		stabilization: {
			fov: 1,
			method: "Default",
			smoothing_params: [
				{ name: "smoothness", value: 1.0 },
				{ name: "smoothness_pitch", value: 0.5 },
				{ name: "smoothness_yaw", value: 0.5 },
				{ name: "smoothness_roll", value: 0.5 },
				{ name: "per_axis", value: 0.0 },
				{ name: "trim_range_only", value: 1.0 },
				{ name: "max_smoothness", value: 1.0 },
				{ name: "alpha_0_1s", value: 0.1 },
			],
			frame_readout_time: calibrationData.frame_readout_time,
			frame_readout_direction: calibrationData.frame_readout_direction,
			adaptive_zoom_window: 0,
			lens_correction_amount: 1,
		},
		offsets: { 0: initialOffsetMs },
		output: {
			codec: "H.265/HEVC",
			codec_options: "",
			output_folder: pathToFileURL(`${outputDir}/`).href,
			output_filename: `${stem}.${track}_stabilized.mp4`,
			output_width: width,
			output_height: height,
			input_filename: basename(videoPath),
			input_url: videoUrl,
			bitrate,
			use_gpu: true,
			audio: false,
			pixel_format: "",
			encoder_options: "",
			metadata: { comment: "" },
			keyframe_distance: 1,
			preserve_other_tracks: false,
			pad_with_black: false,
			export_trims_separately: false,
			audio_codec: "AAC",
			interpolation: "Lanczos4",
		},
	};
}

export function gyroflowProjectForLens({
	format,
	lens,
	motionOriginUs,
	motionTrack,
	quaternions,
	useQuaternions,
	...project
}) {
	return gyroflowProject({
		...project,
		...gyroflowImuSettings(format, lens, useQuaternions),
		quaternions: useQuaternions
			? gyroflowQuaternionMap(
					quaternions,
					motionOriginUs,
					lens === motionTrack ? undefined : QUATERNION_MOUNTING_180.y,
				)
			: undefined,
		track: lens,
	});
}

export function videoMetadata(video) {
	const [fpsNumerator, fpsDenominator] = video.r_frame_rate
		.split("/")
		.map(Number);
	const fps = fpsNumerator / fpsDenominator;
	const durationMs = Number(video.duration) * 1000;
	if (![fps, durationMs].every(Number.isFinite)) {
		throw new Error("Video has incomplete timing metadata");
	}
	const parsedFrames = Number(video.nb_frames);
	const parsedBitrate = Number(video.bit_rate);
	return {
		fps,
		durationMs,
		numFrames: Number.isFinite(parsedFrames)
			? parsedFrames
			: Math.round((durationMs * fps) / 1000),
		bitrate: Number.isFinite(parsedBitrate) ? parsedBitrate / 1_000_000 : 35,
	};
}

export function videoTracksMetadata(videos) {
	if (videos.length < 2) {
		throw new Error(`Found ${videos.length} video track(s), expected 2`);
	}
	return videos.slice(0, 2).map((video) => ({
		...videoMetadata(video),
		height: video.height,
		width: video.width,
	}));
}

async function convert(input, formats) {
	const format = formatFor(input, formats);
	if (!existsSync(input)) throw new Error(`File not found: ${input}`);
	if (
		await formats[format].recover?.(input, { gyroflowProject, videoMetadata })
	) {
		console.log(`Done: ${input}`);
		return;
	}

	const outputDir = dirname(input);
	const stem = `${basename(input, extname(input))}.${format}`;
	const probe = JSON.parse(
		run(
			"ffprobe",
			[
				"-v",
				"error",
				"-show_entries",
				"stream=index,codec_type,width,height,r_frame_rate,bit_rate,duration,nb_frames",
				"-of",
				"json",
				input,
			],
			{ capture: true },
		),
	);
	const videos = probe.streams.filter(
		(stream) => stream.codec_type === "video",
	);
	const trackMetadata = videoTracksMetadata(videos);
	const videoPaths = [0, 1].map((lens) =>
		join(outputDir, `${stem}.${lens}.MP4`),
	);
	for (let lens = 0; lens < 2; lens++) {
		run("ffmpeg", [
			"-hide_banner",
			"-loglevel",
			"error",
			"-y",
			"-i",
			input,
			"-map",
			`0:v:${lens}`,
			"-c",
			"copy",
			videoPaths[lens],
		]);
	}

	const telemetry = JSON.parse(
		run(telemetryDumpBinary(input, formats), [input], { capture: true }),
	);
	const calibration = telemetry.dualLensCalibration;
	const imu = telemetry.imu ?? [];
	const quaternions = telemetry.quaternions ?? [];
	if (!calibration?.primary || !calibration.secondary) {
		throw new Error(`${input} has no dual-lens calibration`);
	}
	if (!calibration.projectionModel) {
		throw new Error(`${input} has no projection model`);
	}
	const derivedGyro = imu.length === 0;
	const motionTrack = gyroflowMotionTrack(format);
	const motionSamples = derivedGyro ? quaternionsToGyro(quaternions) : imu;
	// RIMV timestamps already share video PTS zero; retain delay and preroll.
	const motionOriginUs = format === "rimv" ? 0 : motionSamples[0].timestamp_us;
	const initialOffsetMs = gyroflowInitialOffsetMs(format, motionOriginUs);
	if (format === "osv") {
		console.warn(
			"OSV video/IMU offset is not encoded reliably; run Auto Sync before rendering",
		);
	}
	const gcsvPath = join(outputDir, `${stem}.gcsv`);
	const gcsv = [
		"GYROFLOW IMU LOG",
		"version,1.3",
		`id,${telemetry.cameraBrand}_${telemetry.cameraModel}_RimeCut_${derivedGyro ? "DerivedGyro" : "Normalized"}`.replaceAll(
			" ",
			"_",
		),
		"orientation,XYZ",
		`vendor,${telemetry.cameraBrand}`,
		`videofilename,${stem}.${motionTrack}.MP4`,
		`frame_readout_time,${telemetry.frameReadoutTime ?? 0}`,
		`frame_readout_direction,${readoutDirectionCode(telemetry.frameReadoutDirection)}`,
		"tscale,0.000001",
		`gscale,${gyroflowGcsvScale(derivedGyro)}`,
	];
	if (derivedGyro) {
		gcsv.push("t,gx,gy,gz");
	} else {
		gcsv.push(`ascale,${1 / 9.80665}`, "t,gx,gy,gz,ax,ay,az");
	}
	for (const sample of motionSamples) {
		gcsv.push(
			[
				Math.round(sample.timestamp_us - motionOriginUs),
				...gyroflowGcsvGyro(sample, derivedGyro),
				...(derivedGyro ? [] : sample.accel),
			].join(","),
		);
	}
	await Bun.write(gcsvPath, `${gcsv.join("\n")}\n`);

	const motionPath = gcsvPath;
	// Reintegrate real IMU in Gyroflow. Quaternion-only sources keep their
	// fused attitude rather than integrating a differentiated approximation.
	const useQuaternions = derivedGyro;
	const integrationMethod = useQuaternions
		? GYROFLOW_INTEGRATION_METHOD.BUILT_IN_QUATERNIONS
		: GYROFLOW_INTEGRATION_METHOD.VQF;
	const rawImu = motionSamples.map((sample) => ({
		timestamp_ms: (sample.timestamp_us - motionOriginUs) / 1000,
		gyro: sample.gyro,
		accl: sample.accel ?? [0, 0, 0],
		magn: null,
	}));
	const cameraBrand =
		telemetry.cameraBrand || (format === "osv" ? "DJI" : "Camera");
	const cameraModel = (telemetry.cameraModel || "Camera").replace(
		/^Insta360\s+/,
		"",
	);
	const projectionModel = calibration.projectionModel;
	const source = `${basename(input)} metadata`;
	const common = {
		cameraBrand,
		cameraModel,
		initialOffsetSeconds: initialOffsetMs / 1000,
		projectionModel,
		readoutDirection: readoutDirection(telemetry.frameReadoutDirection),
		readoutMs: telemetry.frameReadoutTime ?? 0,
		source,
	};
	const sourceCalibrations = [calibration.primary, calibration.secondary];
	const convertedCalibrations = sourceCalibrations.map((lens) =>
		toGyroflowCalibration(lens, projectionModel),
	);
	const calibrationProfiles = convertedCalibrations.map((converted, lens) =>
		lensProfile({
			...common,
			...trackMetadata[lens],
			calibration: converted,
			lens: lens === 0 ? "front" : "rear",
			sourceCalibration: sourceCalibrations[lens],
		}),
	);
	for (let lens = 0; lens < 2; lens++) {
		const profile = calibrationProfiles[lens];
		const converted = convertedCalibrations[lens];
		if (
			JSON.stringify(profile.rimecut_source_intrinsics) !==
				JSON.stringify(sourceCalibrations[lens]) ||
			JSON.stringify(profile.fisheye_params.camera_matrix) !==
				JSON.stringify([
					[converted.fx, 0, converted.cx],
					[0, converted.fy, converted.cy],
					[0, 0, 1],
				]) ||
			JSON.stringify(profile.fisheye_params.distortion_coeffs) !==
				JSON.stringify(converted.radialDistortion)
		) {
			throw new Error(`Lens ${lens} calibration provenance mismatch`);
		}
	}
	await Bun.write(
		join(outputDir, `${stem}.source-calibration.json`),
		`${JSON.stringify(
			{
				source_file: input,
				gyroflow_conversion:
					projectionModel === "mei"
						? "MEI fitted to OpenCV fisheye"
						: projectionModel === "double-sphere"
							? "Double Sphere fitted to OpenCV KB4 with a 1 px error gate"
							: "Equidistant mapped to OpenCV fisheye with source k1-k4",
				converted_lenses: convertedCalibrations,
			},
			null,
			2,
		)}\n`,
	);
	for (let lens = 0; lens < 2; lens++) {
		const { bitrate, durationMs, fps, height, numFrames, width } =
			trackMetadata[lens];
		await Bun.write(
			join(outputDir, `${stem}.${lens}.lens.json`),
			`${JSON.stringify(calibrationProfiles[lens], null, 2)}\n`,
		);
		await Bun.write(
			join(outputDir, `${stem}.${lens}.rimecut.gyroflow`),
			`${JSON.stringify(
				gyroflowProjectForLens({
					bitrate,
					calibrationData: calibrationProfiles[lens],
					durationMs,
					format,
					fps,
					height,
					initialOffsetMs,
					integrationMethod,
					lens,
					motionOriginUs,
					motionPath,
					motionTrack,
					numFrames,
					outputDir,
					quaternions,
					rawImu,
					stem,
					useQuaternions,
					videoPath: videoPaths[lens],
					width,
				}),
				null,
				2,
			)}\n`,
		);
	}
	await Bun.write(
		join(outputDir, `${stem}.extrinsics.json`),
		`${JSON.stringify(
			{
				schema: "rimecut.dual-lens-extrinsics.v1",
				source: `${basename(input)} metadata`,
				quaternion_order: "wxyz",
				convention:
					"world_to_camera; secondary_to_primary is metadata residual mounting rotation",
				primary_world_to_camera_q: calibration.primaryWorldToCameraQ,
				secondary_world_to_camera_q: calibration.secondaryWorldToCameraQ,
				secondary_to_primary_q: calibration.secondaryToPrimaryQ,
				primary_translation: [0, 0, 0],
				secondary_translation: [0, 0, 0],
				note: "Gyroflow single-track synchronization uses the matching lens profile and does not consume this dual-lens extrinsics file.",
			},
			null,
			2,
		)}\n`,
	);
	console.log(`Done: ${input}`);
}

export async function exportGyroflowMaterials(inputs, extraFormats = {}) {
	const formats = { ...telemetryDumpBinaries, ...extraFormats };
	if (inputs.length === 0) {
		throw new Error(
			`Pass one or more ${Object.keys(formats)
				.map((ext) => `.${ext}`)
				.join(", ")} files`,
		);
	}
	const requiredFormats = new Set(
		inputs.map((input) => formats[formatFor(input, formats)]),
	);
	for (const config of requiredFormats) {
		if (!existsSync(config.binary)) {
			const build = run(
				"cargo",
				[
					"build",
					"--release",
					"--message-format=json-render-diagnostics",
					"-p",
					config.cargoPackage,
					"--bin",
					config.cargoBinary,
				],
				{ cwd: config.workspaceRoot, capture: true },
			);
			const artifact = build
				.split(/\r?\n/)
				.filter(Boolean)
				.map((line) => JSON.parse(line))
				.find(
					(message) =>
						message.reason === "compiler-artifact" &&
						message.target?.name === config.cargoBinary &&
						message.target?.kind?.includes("bin") &&
						message.executable,
				);
			if (!artifact || !existsSync(artifact.executable)) {
				throw new Error(`Cargo did not produce ${config.cargoBinary}`);
			}
			config.binary = artifact.executable;
		}
	}
	for (const input of inputs) await convert(input, formats);
}

if (import.meta.main) await exportGyroflowMaterials(process.argv.slice(2));
