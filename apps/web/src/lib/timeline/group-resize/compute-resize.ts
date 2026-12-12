import { computeGroupResizeJson } from "rimecut-wasm";
import type { ComputeGroupResizeArgs, GroupResizeResult } from "./types";

/** Rust owns bounds, frame snapping and retime/source mapping on every host. */
export function computeGroupResize(
	args: ComputeGroupResizeArgs,
): GroupResizeResult {
	return JSON.parse(
		computeGroupResizeJson(JSON.stringify(args)),
	) as GroupResizeResult;
}
