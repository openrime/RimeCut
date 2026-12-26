import {
	CodecBackendFailure,
	isCodecErrorCode,
	type CodecTerminalError,
} from "@rimecut/api";
import type { NativeMediaCommandMap } from "./native-codec-protocol";
import type { TrackingCommandMap } from "./tracking-protocol";
import { invokeCommand } from "./commands";
import { nativeMediaPath } from "./native-media-path";

declare const __TAURI_PLATFORM__: string | undefined;

const NATIVE_BINARY_PAYLOAD_ABI_VERSION = 2;
const NATIVE_BINARY_BASE64_COMMAND = "native_plugin_invoke_binary_base64";
const RAW_BINARY_BODY_ERROR = "expected raw binary body";
const BASE64_ALPHABET =
	"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const BASE64_PATTERN =
	/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u;

export interface NativeBinaryInvocation {
	readonly command: "native_plugin_invoke_binary";
	readonly body: Uint8Array;
	readonly options: {
		readonly headers: {
			readonly "x-rimecut-plugin-id": string;
			readonly "x-rimecut-plugin-command": string;
			readonly "x-rimecut-binary-abi": string;
		};
	};
}

export interface NativeBinaryBase64Invocation {
	readonly command: typeof NATIVE_BINARY_BASE64_COMMAND;
	readonly args: {
		readonly payloadBase64: string;
	};
	readonly options: NativeBinaryInvocation["options"];
}

export interface NativePluginCommandMap {
	"native-codec": NativeMediaCommandMap;
	tracking: TrackingCommandMap;
}

export type KnownNativePluginId = keyof NativePluginCommandMap;
export type NativePluginId = KnownNativePluginId | (string & {});

export type NativePluginCommand<PluginId extends KnownNativePluginId> =
	keyof NativePluginCommandMap[PluginId] & string;

type NativeCommandDefinition<
	PluginId extends KnownNativePluginId,
	Command extends NativePluginCommand<PluginId>,
> = NativePluginCommandMap[PluginId][Command];

type NativeCommandArgs<
	PluginId extends KnownNativePluginId,
	Command extends NativePluginCommand<PluginId>,
> =
	NativeCommandDefinition<PluginId, Command> extends {
		payload: infer Payload;
	}
		? [payload: Payload]
		: [];

type NativeCommandOutput<
	PluginId extends KnownNativePluginId,
	Command extends NativePluginCommand<PluginId>,
> =
	NativeCommandDefinition<PluginId, Command> extends {
		output: infer Output;
	}
		? Output
		: never;

export interface NativePluginStatus {
	readonly loaded: boolean;
	readonly error?: string;
}

export function getNativePluginStatus(
	pluginId: NativePluginId,
): Promise<NativePluginStatus> {
	return invokeCommand<NativePluginStatus>("native_plugin_status", {
		pluginId,
	});
}

export function invokeNative<
	const PluginId extends KnownNativePluginId,
	const Command extends NativePluginCommand<PluginId>,
>(
	pluginId: PluginId,
	command: Command,
	...args: NativeCommandArgs<PluginId, Command>
): Promise<NativeCommandOutput<PluginId, Command>>;
export function invokeNative<Output = unknown>(
	pluginId: string,
	command: string,
	payload?: Readonly<Record<string, unknown>>,
): Promise<Output>;
export function invokeNative(
	pluginId: string,
	command: string,
	...args: readonly [Readonly<Record<string, unknown>>?]
): Promise<unknown> {
	let payload: Record<string, unknown> =
		(args[0] as Record<string, unknown>) ?? {};
	if (
		command === "media_open" &&
		typeof payload === "object" &&
		payload !== null &&
		"path" in payload &&
		typeof payload.path === "string"
	) {
		payload = { ...payload, path: nativeMediaPath(payload.path) };
	}
	const invocation = invokeCommand<unknown>("native_plugin_invoke", {
		pluginId,
		command,
		payload,
	});
	return invocation.catch((error) => {
		if (pluginId === "native-codec") {
			throw new CodecBackendFailure(parseNativeCodecError(error));
		}
		const structured = tryParseStructuredCodecError(error);
		if (structured) {
			throw new CodecBackendFailure(structured);
		}
		throw error;
	});
}

function tryParseStructuredCodecError(
	error: unknown,
): CodecTerminalError | null {
	if (error instanceof CodecBackendFailure) return error.terminal;
	const detail = error instanceof Error ? error.message : String(error);
	const start = detail.indexOf("{");
	const end = detail.lastIndexOf("}");
	if (start >= 0 && end > start) {
		try {
			const parsed = JSON.parse(detail.slice(start, end + 1)) as Record<
				string,
				unknown
			>;
			if (isCodecErrorCode(parsed.code)) {
				return {
					code: parsed.code,
					recoverable: parsed.recoverable === true,
					platformDetail:
						typeof parsed.platformDetail === "string"
							? parsed.platformDetail
							: detail,
				};
			}
		} catch {
			return null;
		}
	}
	return null;
}

function parseNativeCodecError(error: unknown): CodecTerminalError {
	const structured = tryParseStructuredCodecError(error);
	if (structured) return structured;
	const detail = error instanceof Error ? error.message : String(error);
	return {
		code: detail.includes("not loaded")
			? "plugin-not-loaded"
			: "runtime-initialization-failed",
		recoverable: false,
		platformDetail: detail,
	};
}

export function createNativeBinaryInvoker(
	commandInvoker: typeof invokeCommand,
	platform = getTauriPlatform(),
): (
	pluginId: string,
	command: string,
	payload: Uint8Array,
) => Promise<Uint8Array> {
	const isAndroid = platform === "android";
	let androidTransport: "raw" | "base64" = "raw";
	type ProbeOutcome =
		| { readonly transport: "raw"; readonly output: Uint8Array }
		| { readonly transport: "base64" };
	let androidProbe: Promise<ProbeOutcome> | undefined;

	const invokeRaw = async (
		pluginId: string,
		command: string,
		payload: Uint8Array,
	): Promise<Uint8Array> => {
		const invocation = describeNativeBinaryInvocation(
			pluginId,
			command,
			payload,
		);
		const output = await commandInvoker<ArrayBuffer>(
			invocation.command,
			invocation.body,
			invocation.options,
		);
		return new Uint8Array(output);
	};

	const invokeBase64 = async (
		pluginId: string,
		command: string,
		payload: Uint8Array,
	): Promise<Uint8Array> => {
		const invocation = describeNativeBinaryBase64Invocation(
			pluginId,
			command,
			payload,
		);
		const output = await commandInvoker<string>(
			invocation.command,
			invocation.args,
			invocation.options,
		);
		if (typeof output !== "string") {
			throw new Error("expected base64 binary response string");
		}
		return decodeBase64Binary(output);
	};

	const invokeAndroid = async (
		pluginId: string,
		command: string,
		payload: Uint8Array,
	): Promise<Uint8Array> => {
		if (androidTransport === "base64") {
			return invokeBase64(pluginId, command, payload);
		}

		const existingProbe = androidProbe;
		if (existingProbe) {
			const outcome = await existingProbe;
			return outcome.transport === "base64"
				? invokeBase64(pluginId, command, payload)
				: invokeRaw(pluginId, command, payload);
		}

		const probe = (async (): Promise<ProbeOutcome> => {
			try {
				const output = await invokeRaw(pluginId, command, payload);
				androidTransport = "raw";
				return { transport: "raw", output };
			} catch (error) {
				if (!isAndroidRawBodyTransportError(error)) throw error;
				androidTransport = "base64";
				return { transport: "base64" };
			}
		})();
		androidProbe = probe;
		try {
			const outcome = await probe;
			return outcome.transport === "base64"
				? invokeBase64(pluginId, command, payload)
				: outcome.output;
		} finally {
			if (androidProbe === probe) androidProbe = undefined;
		}
	};

	return (pluginId, command, payload) =>
		isAndroid
			? invokeAndroid(pluginId, command, payload)
			: invokeRaw(pluginId, command, payload);
}

function getTauriPlatform(): string {
	return typeof __TAURI_PLATFORM__ === "string" ? __TAURI_PLATFORM__ : "";
}

function errorDetail(error: unknown): string {
	if (error instanceof Error) return error.message;
	if (typeof error === "string") return error;
	if (error && typeof error === "object" && "message" in error) {
		const message = (error as { message?: unknown }).message;
		if (typeof message === "string") return message;
	}
	return String(error);
}

export function isAndroidRawBodyTransportError(error: unknown): boolean {
	const detail = errorDetail(error).trim();
	return (
		detail === RAW_BINARY_BODY_ERROR ||
		detail.startsWith(`${RAW_BINARY_BODY_ERROR} when running `)
	);
}

function encodeBase64Binary(bytes: Uint8Array): string {
	const output: string[] = [];
	for (let offset = 0; offset < bytes.length; offset += 3) {
		const first = bytes[offset] ?? 0;
		const second = bytes[offset + 1];
		const third = bytes[offset + 2];
		output.push(
			BASE64_ALPHABET[first >> 2] ?? "",
			BASE64_ALPHABET[((first & 0x03) << 4) | ((second ?? 0) >> 4)] ?? "",
			second === undefined
				? "="
				: (BASE64_ALPHABET[((second & 0x0f) << 2) | ((third ?? 0) >> 6)] ?? ""),
			third === undefined ? "=" : (BASE64_ALPHABET[third & 0x3f] ?? ""),
		);
	}
	return output.join("");
}

function base64Value(character: string): number {
	const value = BASE64_ALPHABET.indexOf(character);
	if (value < 0) throw new Error("invalid base64 binary response");
	return value;
}

function decodeBase64Binary(encoded: string): Uint8Array {
	if (!BASE64_PATTERN.test(encoded)) {
		throw new Error("invalid base64 binary response");
	}
	const padding = encoded.endsWith("==") ? 2 : encoded.endsWith("=") ? 1 : 0;
	const output = new Uint8Array((encoded.length / 4) * 3 - padding);
	for (let offset = 0; offset < encoded.length; offset += 4) {
		const first = base64Value(encoded[offset] ?? "");
		const second = base64Value(encoded[offset + 1] ?? "");
		const third =
			encoded[offset + 2] === "=" ? 0 : base64Value(encoded[offset + 2] ?? "");
		const fourth =
			encoded[offset + 3] === "=" ? 0 : base64Value(encoded[offset + 3] ?? "");
		const outputOffset = (offset / 4) * 3;
		if (outputOffset < output.length) {
			output[outputOffset] = (first << 2) | (second >> 4);
		}
		if (outputOffset + 1 < output.length) {
			output[outputOffset + 1] = ((second & 0x0f) << 4) | (third >> 2);
		}
		if (outputOffset + 2 < output.length) {
			output[outputOffset + 2] = ((third & 0x03) << 6) | fourth;
		}
	}
	if (encodeBase64Binary(output) !== encoded) {
		throw new Error("invalid base64 binary response");
	}
	return output;
}

/** Invoke a native plugin with opaque bytes; the host never parses the payload as JSON. */
export const invokeNativeBinary = createNativeBinaryInvoker(invokeCommand);

export function describeNativeBinaryInvocation(
	pluginId: string,
	command: string,
	payload: Uint8Array,
): NativeBinaryInvocation {
	return {
		command: "native_plugin_invoke_binary",
		body: payload,
		options: {
			headers: {
				"x-rimecut-plugin-id": pluginId,
				"x-rimecut-plugin-command": command,
				"x-rimecut-binary-abi": String(NATIVE_BINARY_PAYLOAD_ABI_VERSION),
			},
		},
	};
}

export function describeNativeBinaryBase64Invocation(
	pluginId: string,
	command: string,
	payload: Uint8Array,
): NativeBinaryBase64Invocation {
	return {
		command: NATIVE_BINARY_BASE64_COMMAND,
		args: {
			payloadBase64: encodeBase64Binary(payload),
		},
		options: {
			headers: {
				"x-rimecut-plugin-id": pluginId,
				"x-rimecut-plugin-command": command,
				"x-rimecut-binary-abi": String(NATIVE_BINARY_PAYLOAD_ABI_VERSION),
			},
		},
	};
}
