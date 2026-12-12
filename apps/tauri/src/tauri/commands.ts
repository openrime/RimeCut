import { invoke } from "@tauri-apps/api/core";
import type { InvokeArgs, InvokeOptions } from "@tauri-apps/api/core";

export function invokeCommand<T>(
	cmd: string,
	args?: InvokeArgs,
	options?: InvokeOptions,
): Promise<T> {
	return options === undefined
		? invoke<T>(cmd, args)
		: invoke<T>(cmd, args, options);
}
