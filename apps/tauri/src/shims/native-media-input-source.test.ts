import { beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { CustomSource, UrlSource } from "mediabunny";
import { mediaInputSourceAdapter } from "./native-media-input-source";

const invoke = mock(
	async (command: string, payload: Record<string, number | string>) => {
		if (command === "media_source_size") return 6;
		if (command === "media_read_range") {
			const start = payload.start as number;
			const end = payload.end as number;
			return Uint8Array.from([10, 20, 30, 40, 50, 60].slice(start, end)).buffer;
		}
		throw new Error(`Unexpected Tauri command: ${command}`);
	},
);

const convertFileSrc = mock((path: string) => `asset://${path}`);

mock.module("@tauri-apps/api/core", () => ({
	convertFileSrc,
	invoke: async () => {
		throw new Error(
			"Unexpected direct @tauri-apps/api/core invoke in input-source tests",
		);
	},
}));

const invokeCommand = mock(
	async (command: string, payload: Record<string, number | string>) => {
		if (command === "media_source_size" || command === "media_read_range") {
			return invoke(command, payload);
		}
		if (command === "media_allow_path") return undefined;
		if (command === "android_media_source_size") return 6;
		if (command === "android_read_media_range") {
			const start = payload.start as number;
			const end = payload.end as number;
			return Uint8Array.from([10, 20, 30, 40, 50, 60].slice(start, end)).buffer;
		}
		throw new Error(`Unexpected command: ${command}`);
	},
);

mock.module("../tauri/commands", () => ({ invokeCommand }));

const source = {
	kind: "content-uri" as const,
	uri: "content://media/video/42",
	capabilityId: "content://media/video/42",
	grantDisposition: "persisted" as const,
};

describe("native MediaSource adapter", () => {
	beforeEach(() => {
		invoke.mockClear();
		invokeCommand.mockClear();
		convertFileSrc.mockClear();
	});

	test("publishes the path adapter for runtime plugins", async () => {
		const { mediaInputSourceAdapter } = await import(
			"./native-media-input-source"
		);
		expect(
			(globalThis as Record<string, unknown>)
				.__RIMECUT_NATIVE_MEDIA_INPUT_SOURCE__,
		).toBe(mediaInputSourceAdapter);
	});

	for (const kind of ["native-path", "app-container-path"] as const) {
		test(`backs ${kind} with exact bounded IPC reads`, async () => {
			const { mediaInputSourceAdapter } = await import(
				"./native-media-input-source"
			);
			const input = mediaInputSourceAdapter.create({
				kind,
				path: "D:/clip.insv",
			});
			expect(input).toBeInstanceOf(CustomSource);

			const options = (input as CustomSource)._options;
			expect(await options.getSize()).toBe(6);
			expect(Array.from((await options.read(1, 4)) as Uint8Array)).toEqual([
				20, 30, 40,
			]);
			expect(invoke).toHaveBeenCalledWith("media_read_range", {
				path: "D:/clip.insv",
				start: 1,
				end: 4,
			});
		});
	}

	test("prepares an asset URL before transferring a path to the Worker", async () => {
		const { mediaInputSourceAdapter } = await import(
			"./native-media-input-source"
		);
		const url =
			await mediaInputSourceAdapter.prepareWorkerSource?.("D:/clip.mp4");
		expect(invokeCommand).toHaveBeenCalledWith("media_allow_path", {
			path: "D:/clip.mp4",
		});
		expect(url).toBe("asset://D:/clip.mp4");
		const input = mediaInputSourceAdapter.create({
			kind: "app-container-path",
			path: url ?? "",
		});
		expect(input).toBeInstanceOf(UrlSource);
		expect(invoke).not.toHaveBeenCalled();
	});

	test("uses HTTP range transport for a prepared Worker asset URL", async () => {
		const { mediaInputSourceAdapter } = await import(
			"./native-media-input-source"
		);
		const input = mediaInputSourceAdapter.create({
			kind: "app-container-path",
			path: "http://asset.localhost/D%3A%5Cclip.mp4",
		});
		expect(input).toBeInstanceOf(UrlSource);
	});

	test("backs content URIs with bounded random-access reads", async () => {
		const { mediaInputSourceAdapter } = await import(
			"./native-media-input-source"
		);
		const input = mediaInputSourceAdapter.create(source);
		expect(input).toBeInstanceOf(CustomSource);

		const options = (input as CustomSource)._options;
		expect(await options.getSize()).toBe(6);
		expect(Array.from((await options.read(1, 4)) as Uint8Array)).toEqual([
			20, 30, 40,
		]);
		expect(invokeCommand).toHaveBeenCalledWith("android_read_media_range", {
			uri: source.uri,
			start: 1,
			end: 4,
		});
	});

	test("limits Blob-only fallback materialization", async () => {
		invokeCommand.mockImplementationOnce(async () => 16 * 1024 * 1024 + 1);
		const { mediaInputSourceAdapter } = await import(
			"./native-media-input-source"
		);

		await expect(mediaInputSourceAdapter.readBlob(source)).rejects.toThrow(
			"too large for Blob-only processing",
		);
		expect(invokeCommand).toHaveBeenCalledTimes(1);
	});

	for (const kind of ["native-path", "app-container-path"] as const) {
		test(`authorizes a ${kind} before converting or fetching its Blob`, async () => {
			const authorization = Promise.withResolvers<undefined>();
			invokeCommand.mockImplementationOnce(() => authorization.promise);
			const fetchSpy = spyOn(globalThis, "fetch").mockResolvedValue(
				new Response(new Blob(["image"], { type: "image/png" })),
			);
			try {
				const result = mediaInputSourceAdapter.readBlob({
					kind,
					path: "D:/photo.png",
				});
				expect(invokeCommand).toHaveBeenCalledWith("media_allow_path", {
					path: "D:/photo.png",
				});
				expect(convertFileSrc).not.toHaveBeenCalled();
				expect(fetchSpy).not.toHaveBeenCalled();
				authorization.resolve(undefined);
				expect(await (await result).text()).toBe("image");
				expect(convertFileSrc).toHaveBeenCalledWith("D:/photo.png");
				expect(fetchSpy).toHaveBeenCalledWith("asset://D:/photo.png");
			} finally {
				fetchSpy.mockRestore();
			}
		});
	}

	test("reads prepared asset URLs without authorizing or converting them again", async () => {
		const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(
			async () => new Response("image"),
		);
		try {
			for (const kind of ["native-path", "app-container-path"] as const) {
				for (const path of [
					"asset://photo.png",
					"http://asset.localhost/photo.png",
					"https://asset.localhost/photo.png",
				]) {
					const blob = await mediaInputSourceAdapter.readBlob({ kind, path });
					expect(await blob.text()).toBe("image");
					expect(fetchSpy).toHaveBeenLastCalledWith(path);
				}
			}
			expect(invokeCommand).not.toHaveBeenCalled();
			expect(convertFileSrc).not.toHaveBeenCalled();
		} finally {
			fetchSpy.mockRestore();
		}
	});

	test("does not fetch when path authorization fails", async () => {
		invokeCommand.mockRejectedValueOnce(new Error("permission denied"));
		const fetchSpy = spyOn(globalThis, "fetch");
		try {
			await expect(
				mediaInputSourceAdapter.readBlob({
					kind: "native-path",
					path: "D:/photo.png",
				}),
			).rejects.toThrow("permission denied");
			expect(convertFileSrc).not.toHaveBeenCalled();
			expect(fetchSpy).not.toHaveBeenCalled();
		} finally {
			fetchSpy.mockRestore();
		}
	});

	test("propagates fetch and unsuccessful-response read errors", async () => {
		const fetchSpy = spyOn(globalThis, "fetch")
			.mockRejectedValueOnce(new Error("transport failed"))
			.mockResolvedValueOnce(new Response(null, { status: 403 }));
		try {
			const pathSource = {
				kind: "app-container-path" as const,
				path: "D:/photo.png",
			};
			await expect(
				mediaInputSourceAdapter.readBlob(pathSource),
			).rejects.toThrow("transport failed");
			await expect(
				mediaInputSourceAdapter.readBlob(pathSource),
			).rejects.toThrow("Failed to read media source: 403");
		} finally {
			fetchSpy.mockRestore();
		}
	});

	test("returns Files directly and materializes content URI bytes without fetch", async () => {
		const file = new File(["image"], "photo.png", { type: "image/png" });
		const fetchSpy = spyOn(globalThis, "fetch");
		try {
			expect(
				await mediaInputSourceAdapter.readBlob({ kind: "file", file }),
			).toBe(file);
			const blob = await mediaInputSourceAdapter.readBlob(source);
			expect(Array.from(new Uint8Array(await blob.arrayBuffer()))).toEqual([
				10, 20, 30, 40, 50, 60,
			]);
			expect(fetchSpy).not.toHaveBeenCalled();
			expect(convertFileSrc).not.toHaveBeenCalled();
		} finally {
			fetchSpy.mockRestore();
		}
	});

	test("probes external source availability and reports missing files as offline", async () => {
		const fetchSpy = spyOn(globalThis, "fetch")
			.mockResolvedValueOnce(new Response(null, { status: 200 }))
			.mockResolvedValueOnce(new Response(null, { status: 404 }));
		try {
			const file = new File(["video"], "clip.mp4", { type: "video/mp4" });
			expect(
				await mediaInputSourceAdapter.isSourceAvailable?.({
					kind: "file",
					file,
				}),
			).toBe(true);

			expect(
				await mediaInputSourceAdapter.isSourceAvailable?.({
					kind: "app-container-path",
					path: "D:/existing.mp4",
				}),
			).toBe(true);
			expect(invokeCommand).toHaveBeenLastCalledWith("media_source_size", {
				path: "D:/existing.mp4",
			});

			invokeCommand.mockRejectedValueOnce(
				new Error(
					"stat media source: The system cannot find the file specified. (os error 2)",
				),
			);
			expect(
				await mediaInputSourceAdapter.isSourceAvailable?.({
					kind: "app-container-path",
					path: "D:/deleted.mp4",
				}),
			).toBe(false);

			expect(
				await mediaInputSourceAdapter.isSourceAvailable?.({
					kind: "content-uri",
					uri: "content://media/video/42",
					capabilityId: "content://media/video/42",
					grantDisposition: "persisted",
				}),
			).toBe(true);
			invokeCommand.mockRejectedValueOnce(new Error("URI permission revoked"));
			expect(
				await mediaInputSourceAdapter.isSourceAvailable?.({
					kind: "content-uri",
					uri: "content://media/video/99",
					capabilityId: "content://media/video/99",
					grantDisposition: "persisted",
				}),
			).toBe(false);

			expect(
				await mediaInputSourceAdapter.isSourceAvailable?.({
					kind: "native-path",
					path: "http://asset.localhost/D%3A%5Cpresent.mp4",
				}),
			).toBe(true);
			expect(
				await mediaInputSourceAdapter.isSourceAvailable?.({
					kind: "native-path",
					path: "http://asset.localhost/D%3A%5Cmissing.mp4",
				}),
			).toBe(false);
		} finally {
			fetchSpy.mockRestore();
		}
	});
});
