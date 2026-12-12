import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { MediaSource } from "@rimecut/api";
import { injectionDispatcher } from "@/lib/plugins/dispatcher";
import {
	checkMediaAdmission,
	clearValidatedSources,
	isSourceValidated,
} from "../media-admission";

describe("checkMediaAdmission", () => {
	beforeEach(() => {
		injectionDispatcher.clear();
		clearValidatedSources();
	});

	afterEach(() => {
		injectionDispatcher.clear();
		clearValidatedSources();
	});

	test("unclaimed source is admitted by default and NOT cached in validatedSources", async () => {
		const source: MediaSource = {
			kind: "file",
			file: new File(["data"], "sample.mp4"),
		};

		const result = await checkMediaAdmission(source);
		expect(result.claimed).toBe(false);
		expect(result.admitted).toBe(true);
		expect(isSourceValidated(source)).toBe(false);
	});

	test("claimed and admitted source is cached in validatedSources", async () => {
		let dispatchCount = 0;
		injectionDispatcher.register({
			featureId: "test-plugin",
			point: "media.sourceAdmission",
			handle: async () => {
				dispatchCount += 1;
				return { claimed: true, admitted: true };
			},
		});

		const source: MediaSource = {
			kind: "native-path",
			path: "/media/video.mp4",
		};

		const firstResult = await checkMediaAdmission(source);
		expect(firstResult.claimed).toBe(true);
		expect(firstResult.admitted).toBe(true);
		expect(dispatchCount).toBe(1);
		expect(isSourceValidated(source)).toBe(true);

		// Second check hits WeakSet cache without dispatching again
		const secondResult = await checkMediaAdmission(source);
		expect(secondResult.claimed).toBe(true);
		expect(secondResult.admitted).toBe(true);
		expect(dispatchCount).toBe(1);
	});

	test("claimed and rejected source surfaces rejection notice and is NOT cached", async () => {
		injectionDispatcher.register({
			featureId: "strict-plugin",
			point: "media.sourceAdmission",
			handle: async (ctx) => {
				if (ctx.fileName?.endsWith(".legacy")) {
					return {
						claimed: true,
						admitted: false,
						detectedVersion: "1.0",
						supportedVersion: "3.0",
						rejection: {
							status: "transfer-required",
							cause: "Legacy version not supported",
						},
					};
				}
				return { claimed: false, admitted: true };
			},
		});

		const source: MediaSource = {
			kind: "native-path",
			path: "/media/clip.legacy",
		};

		const result = await checkMediaAdmission(source);
		expect(result.claimed).toBe(true);
		expect(result.admitted).toBe(false);
		expect(result.rejection).toBeDefined();
		expect(result.rejection?.fileName).toBe("clip.legacy");
		expect(result.rejection?.sourcePath).toBe("/media/clip.legacy");
		expect(result.rejection?.status).toBe("transfer-required");
		expect(result.rejection?.cause).toBe("Legacy version not supported");
		expect(result.detectedVersion).toBe("1.0");
		expect(result.supportedVersion).toBe("3.0");
		expect(isSourceValidated(source)).toBe(false);
	});

	test("late plugin registration clears cached validations so policy is not bypassed", async () => {
		const source: MediaSource = {
			kind: "native-path",
			path: "/media/asset.bin",
		};

		// 1. Initial admission under permissive plugin
		injectionDispatcher.register({
			featureId: "permissive-plugin",
			point: "media.sourceAdmission",
			handle: async () => ({ claimed: true, admitted: true }),
		});

		const initialResult = await checkMediaAdmission(source);
		expect(initialResult.admitted).toBe(true);
		expect(isSourceValidated(source)).toBe(true);

		// 2. Late registration of a strict policy plugin
		injectionDispatcher.register({
			featureId: "strict-policy-plugin",
			point: "media.sourceAdmission",
			priority: -10, // Higher priority
			handle: async () => ({
				claimed: true,
				admitted: false,
				rejection: { status: "invalid", cause: "Rejected by late policy" },
			}),
		});

		// Cache was cleared upon registration
		expect(isSourceValidated(source)).toBe(false);

		// 3. Re-evaluating now enforces the new policy
		const strictResult = await checkMediaAdmission(source);
		expect(strictResult.claimed).toBe(true);
		expect(strictResult.admitted).toBe(false);
		expect(strictResult.rejection?.cause).toBe("Rejected by late policy");
	});

	test("plugin unload clears cached validations", async () => {
		const source: MediaSource = {
			kind: "native-path",
			path: "/media/asset.bin",
		};

		injectionDispatcher.register({
			featureId: "temporary-plugin",
			point: "media.sourceAdmission",
			handle: async () => ({ claimed: true, admitted: true }),
		});

		await checkMediaAdmission(source);
		expect(isSourceValidated(source)).toBe(true);

		// Unloading the feature clears cache
		injectionDispatcher.unregisterFeature("temporary-plugin");
		expect(isSourceValidated(source)).toBe(false);

		// Now unclaimed by default
		const postUnloadResult = await checkMediaAdmission(source);
		expect(postUnloadResult.claimed).toBe(false);
		expect(postUnloadResult.admitted).toBe(true);
	});

	test("resolves fileName and sourcePath correctly across source kinds", async () => {
		let capturedFileName = "";
		injectionDispatcher.register({
			featureId: "inspect-plugin",
			point: "media.sourceAdmission",
			handle: async (ctx) => {
				capturedFileName = ctx.fileName ?? "";
				return { claimed: true, admitted: true };
			},
		});

		const fileSource: MediaSource = {
			kind: "file",
			file: new File([], "web-doc.ext"),
		};
		await checkMediaAdmission(fileSource);
		expect(capturedFileName).toBe("web-doc.ext");

		const nativeSource: MediaSource = {
			kind: "native-path",
			path: "C:\\Users\\Video\\scene.ext",
		};
		await checkMediaAdmission(nativeSource);
		expect(capturedFileName).toBe("scene.ext");

		const uriSource: MediaSource = {
			kind: "content-uri",
			uri: "content://media/external/images/media/42",
			capabilityId: "media-import-42",
			grantDisposition: "persisted",
			displayName: "photo.jpg",
		};
		await checkMediaAdmission(uriSource);
		expect(capturedFileName).toBe("photo.jpg");
	});
});
