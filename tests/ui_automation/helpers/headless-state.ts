// Test-owned wire decoder: no application-src imports across package boundaries.
// Install in the browser realm so Raw responses are decoded BEFORE WebDriver
// serializes results. The probes still use the real __TAURI_INTERNALS__.invoke.
export type HeadlessStateWindow = Window & {
	__rimecutDecodeHeadlessState: <T>(command: string, value: unknown) => T;
};

export async function installHeadlessStateDecoder(): Promise<void> {
	await browser.execute(() => {
		(window as HeadlessStateWindow).__rimecutDecodeHeadlessState = <T>(
			command: string,
			value: unknown,
		): T => {
			if (
				![
					"headless_snapshot",
					"headless_apply",
					"headless_select_provider",
					"headless_execute_edit",
					"headless_undo_edit",
					"headless_redo_edit",
					"headless_drain_events",
				].includes(command)
			)
				return value as T;
			let bytes: ArrayBuffer | Uint8Array;
			if (value instanceof ArrayBuffer || value instanceof Uint8Array) {
				bytes = value;
			} else if (
				Array.isArray(value) &&
				value.length > 0 &&
				value.some((entry) => typeof entry === "number")
			) {
				for (const entry of value) {
					if (!Number.isInteger(entry) || entry < 0 || entry > 255)
						throw new TypeError("Invalid Headless state response byte array");
				}
				bytes = new Uint8Array(value);
			} else {
				return value as T;
			}
			return JSON.parse(
				new TextDecoder("utf-8", { fatal: true }).decode(bytes),
			);
		};
	});
}
