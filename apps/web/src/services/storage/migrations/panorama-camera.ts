import { isRecord } from "./transformers/utils";

const LEGACY_CAMERA_FIELDS = [
	"panorama.correction",
	"params.panorama.correction",
	"panorama.viewFov",
	"params.panorama.viewFov",
	"panorama.projectionVersion",
	"params.panorama.projectionVersion",
];

/** Only candidate local records cross the WASM bridge. Rust owns conversion and validation. */
export function needsPanoramaCameraMigration(value: unknown): boolean {
	if (!isRecord(value)) return false;
	if (LEGACY_CAMERA_FIELDS.some((key) => Object.hasOwn(value, key)))
		return true;
	const params = isRecord(value.params) ? value.params : undefined;
	const mode = params?.["panorama.mode"];
	if (
		mode !== undefined &&
		mode !== "little-planet" &&
		mode !== "erp" &&
		mode !== "avm"
	)
		return true;
	const animations = isRecord(value.animations) ? value.animations : undefined;
	if (
		animations &&
		(mode === undefined || mode === "little-planet") &&
		["panorama.fov", "panorama.distortion"].some(
			(path) =>
				params?.[path] === undefined &&
				(Object.hasOwn(animations, path) ||
					Object.hasOwn(animations, `params.${path}`)),
		)
	)
		return true;
	return Object.values(value).some(needsPanoramaCameraMigration);
}
