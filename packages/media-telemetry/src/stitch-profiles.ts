export interface FisheyeCalibration {
	focalLength: number;
	centerX: number;
	centerY: number;
	calibWidth: number;
	calibHeight: number;
}

export interface StitchProfile {
	device: string;
	resolutions: Array<{
		width: number;
		height: number;
		front: FisheyeCalibration;
		rear: FisheyeCalibration;
		blendAngleDeg: number;
	}>;
}

const builtinProfiles: StitchProfile[] = [
	{
		device: "insta360",
		resolutions: [
			{
				width: 2880,
				height: 2880,
				front: { focalLength: 910, centerX: 1440, centerY: 1440, calibWidth: 2880, calibHeight: 2880 },
				rear: { focalLength: 910, centerX: 1440, centerY: 1440, calibWidth: 2880, calibHeight: 2880 },
				blendAngleDeg: 15,
			},
			{
				width: 3840,
				height: 3840,
				front: { focalLength: 1213, centerX: 1920, centerY: 1920, calibWidth: 3840, calibHeight: 3840 },
				rear: { focalLength: 1213, centerX: 1920, centerY: 1920, calibWidth: 3840, calibHeight: 3840 },
				blendAngleDeg: 15,
			},
		],
	},
	{
		device: "dji",
		resolutions: [
			{
				width: 3840,
				height: 3840,
				front: { focalLength: 1213, centerX: 1920, centerY: 1920, calibWidth: 3840, calibHeight: 3840 },
				rear: { focalLength: 1213, centerX: 1920, centerY: 1920, calibWidth: 3840, calibHeight: 3840 },
				blendAngleDeg: 12,
			},
		],
	},
	{
		device: "gopro",
		resolutions: [
			{
				width: 2272,
				height: 2272,
				front: { focalLength: 717, centerX: 1136, centerY: 1136, calibWidth: 2272, calibHeight: 2272 },
				rear: { focalLength: 717, centerX: 1136, centerY: 1136, calibWidth: 2272, calibHeight: 2272 },
				blendAngleDeg: 15,
			},
		],
	},
];

const userProfiles: StitchProfile[] = [];

export function registerStitchProfiles(profiles: StitchProfile[]): void {
	userProfiles.push(...profiles);
}

export function findStitchProfile(
	device: string,
	width: number,
	height: number,
): {
	front: FisheyeCalibration;
	rear: FisheyeCalibration;
	blendAngleDeg: number;
} | null {
	const allProfiles = [...userProfiles, ...builtinProfiles];
	for (const profile of allProfiles) {
		if (!device.toLowerCase().includes(profile.device)) continue;
		let bestMatch = null;
		let bestDist = Infinity;
		for (const res of profile.resolutions) {
			const dist = Math.abs(res.width - width) + Math.abs(res.height - height);
			if (dist < bestDist) {
				bestDist = dist;
				bestMatch = res;
			}
		}
		if (bestMatch) {
			const scaleX = width / bestMatch.front.calibWidth;
			const scaleY = height / bestMatch.front.calibHeight;
			return {
				front: {
					focalLength: bestMatch.front.focalLength * scaleX,
					centerX: bestMatch.front.centerX * scaleX,
					centerY: bestMatch.front.centerY * scaleY,
					calibWidth: width,
					calibHeight: height,
				},
				rear: {
					focalLength: bestMatch.rear.focalLength * scaleX,
					centerX: bestMatch.rear.centerX * scaleX,
					centerY: bestMatch.rear.centerY * scaleY,
					calibWidth: width,
					calibHeight: height,
				},
				blendAngleDeg: bestMatch.blendAngleDeg,
			};
		}
	}
	return null;
}
