import type { PanoramaViewAdapter } from "@rimecut/plugin-panorama/runtime";

/**
 * Computes the observer quaternion [w, x, y, z] for the globe gauge from yaw and pitch.
 * Centered on +Z, Y down (default identity is [1, 0, 0, 0]).
 */
export function computeObserverQuaternion(
	yawDeg: number,
	pitchDeg: number,
): [number, number, number, number] {
	const y = ((yawDeg || 0) * Math.PI) / 180 / 2;
	const p = ((pitchDeg || 0) * Math.PI) / 180 / 2;
	const cy = Math.cos(y);
	const sy = Math.sin(y);
	const cp = Math.cos(p);
	const sp = Math.sin(p);

	const w = cy * cp;
	const x = cy * sp;
	const yq = sy * cp;
	const z = -sy * sp;

	const norm = Math.hypot(w, x, yq, z);
	if (norm < 1e-6) {
		return [1, 0, 0, 0];
	}
	return [w / norm, x / norm, yq / norm, z / norm];
}

/**
 * Converts panorama pose to a 3x3 row-major rotation matrix, matching Rust compositor pose_to_matrix.
 */
export function poseToMatrix(
	pose: { pan: number; tilt: number; roll: number },
	panDirection: number,
): [number, number, number, number, number, number, number, number, number] {
	const s = panDirection < 0 ? -1 : 1;
	const offset = panDirection < 0 ? Math.PI : 0;
	const yaw = ((pose.pan * Math.PI) / 180) * s + offset;
	const pitch = (pose.tilt * Math.PI) / 180;
	const roll = (pose.roll * Math.PI) / 180;

	const cy = Math.cos(yaw);
	const sy = Math.sin(yaw);
	const cp = Math.cos(pitch);
	const sp = Math.sin(pitch);
	const cr = Math.cos(roll);
	const sr = Math.sin(roll);

	return [
		cy * cr - sy * sp * sr,
		cy * sr + sy * sp * cr,
		-sy * cp,
		-cp * sr,
		cp * cr,
		sp,
		sy * cr + cy * sp * sr,
		sy * sr - cy * sp * cr,
		cy * cp,
	];
}

/**
 * Multiplies two 3x3 row-major matrices: out = a * b.
 */
export function mat3Mul(
	a: readonly number[],
	b: readonly number[],
): [number, number, number, number, number, number, number, number, number] {
	const out = new Array<number>(9);
	for (let r = 0; r < 3; r++) {
		for (let c = 0; c < 3; c++) {
			out[r * 3 + c] =
				a[r * 3 + 0] * b[0 * 3 + c] +
				a[r * 3 + 1] * b[1 * 3 + c] +
				a[r * 3 + 2] * b[2 * 3 + c];
		}
	}
	return out as unknown as [
		number,
		number,
		number,
		number,
		number,
		number,
		number,
		number,
		number,
	];
}

/**
 * Transposes a 3x3 matrix (row-major).
 */
export function mat3Transpose(
	m: readonly number[],
): [number, number, number, number, number, number, number, number, number] {
	return [m[0], m[3], m[6], m[1], m[4], m[7], m[2], m[5], m[8]];
}

/**
 * Transposes a 3x3 matrix from row-major to COLUMN-major order.
 */
export function rowMajorToColMajor(
	m: readonly number[],
): [number, number, number, number, number, number, number, number, number] {
	return mat3Transpose(m);
}

/**
 * Computes canonical viewRotation matrix (COLUMN-major 3x3) taking output camera ray -> canonical ERP.
 *
 * Formula:
 *   M = B^-1 * Reff0^-1 * ReffUser * B
 * where:
 *   B is adapter.preView (orthogonal)
 *   Reff0 is poseToMatrix({ pan: 0, tilt: 0, roll: 0 }, panDirection)
 *   ReffUser is poseToMatrix(userPose, panDirection)
 * Produces proper orthonormal physical rotation with det(M) = +1 across MEI, DS, and ERP.
 */
export function computeGlobeViewRotation({
	pose,
	adapter,
}: {
	pose: { pan: number; tilt: number; roll: number };
	adapter?: PanoramaViewAdapter | null;
}): [number, number, number, number, number, number, number, number, number] {
	const panDirection = adapter?.panDirection ?? 1;
	const B = adapter?.preView ?? [1, 0, 0, 0, 1, 0, 0, 0, 1];
	const BInv = mat3Transpose(B);

	const Reff0 = poseToMatrix({ pan: 0, tilt: 0, roll: 0 }, panDirection);
	const Reff0Inv = mat3Transpose(Reff0);

	const ReffUser = poseToMatrix(pose, panDirection);
	const RRel = mat3Mul(Reff0Inv, ReffUser);
	const MTemp = mat3Mul(BInv, RRel);
	const MRow = mat3Mul(MTemp, B);

	return rowMajorToColMajor(MRow);
}

/** Convert a column-major rotation to a WXYZ quaternion without using Euler angles. */
export function quaternionFromGlobeViewRotation(
	rotation: ReturnType<typeof computeGlobeViewRotation>,
): [number, number, number, number] {
	const [xx, yx, zx, xy, yy, zy, xz, yz, zz] = rotation;
	const trace = xx + yy + zz;
	if (trace > 0) {
		const scale = 2 * Math.sqrt(1 + trace);
		return [scale / 4, (zy - yz) / scale, (xz - zx) / scale, (yx - xy) / scale];
	}
	if (xx > yy && xx > zz) {
		const scale = 2 * Math.sqrt(1 + xx - yy - zz);
		return [(zy - yz) / scale, scale / 4, (xy + yx) / scale, (xz + zx) / scale];
	}
	if (yy > zz) {
		const scale = 2 * Math.sqrt(1 + yy - xx - zz);
		return [(xz - zx) / scale, (xy + yx) / scale, scale / 4, (yz + zy) / scale];
	}
	const scale = 2 * Math.sqrt(1 + zz - xx - yy);
	return [(yx - xy) / scale, (xz + zx) / scale, (yz + zy) / scale, scale / 4];
}

/**
 * Clamps finite globe zoom to agreed [0.65, 1.5] range. Defaults to 1.0.
 */
export function clampGlobeZoom(zoom: number | undefined): number {
	if (zoom === undefined || !Number.isFinite(zoom)) return 1.0;
	return Math.max(0.65, Math.min(1.5, zoom));
}
