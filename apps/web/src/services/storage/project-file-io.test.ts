import { expect, test } from "bun:test";
import { pickProjectFileDestination } from "./project-file-io";

test("cancel does not write and failed writes abort before publishing", async () => {
	const previous = Object.getOwnPropertyDescriptor(globalThis, "window");
	let closed = false;
	let aborted = false;
	Object.defineProperty(globalThis, "window", {
		configurable: true,
		value: {
			showSaveFilePicker: async () => ({
				createWritable: async () => ({
					write: async () => {
						throw new Error("disk full");
					},
					close: async () => {
						closed = true;
					},
					abort: async () => {
						aborted = true;
					},
				}),
			}),
		},
	});
	try {
		const target = await pickProjectFileDestination("film.rimp");
		await expect(target?.write("project")).rejects.toThrow("disk full");
		expect(aborted).toBe(true);
		expect(closed).toBe(false);
		Object.assign(window, {
			showSaveFilePicker: async () => {
				throw new DOMException("cancel", "AbortError");
			},
		});
		expect(await pickProjectFileDestination("film.rimp")).toBeNull();
	} finally {
		if (previous) Object.defineProperty(globalThis, "window", previous);
		else Reflect.deleteProperty(globalThis, "window");
	}
});
