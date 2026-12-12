import { expect, test } from "bun:test";
import {
	createInMemoryEngine,
	type OpaqueFrameHandle,
	type ProjectDocument,
} from "../src/headless/host";

const document: ProjectDocument = {
	projectId: "resources",
	schemaVersion: 2,
	revision: { counter: 0, hash: "0".repeat(64) },
	metadata: {
		title: "resources",
		createdAtMs: 0,
		updatedAtMs: 0,
		host: { platform: "web", appVersion: "0.4.0" },
	},
	providers: {},
	timeline: {
		durationMicroseconds: 1,
		frameRateNumerator: 30,
		frameRateDenominator: 1,
		sampleRate: 48000,
		channels: 2,
	},
	scenes: [],
};

test("media and frame resource lifetimes use explicit session methods", async () => {
	const session = await createInMemoryEngine().openSession({ document });
	const media = await session.openMedia({
		mediaId: "m1",
		kind: "pool",
		locator: "asset-1",
		mimeType: "video/mp4",
	});
	expect(media).toEqual({ mediaId: "m1", descriptorVersion: 1 });
	await session.updateMediaMetadata("m1", {
		telemetryStatus: "ready",
		gyro: { hasImu: true },
	});
	await expect(
		session.openMedia({ mediaId: "m1", kind: "pool", locator: "replacement" }),
	).rejects.toMatchObject({ code: "media-source-unreadable" });
	await session.closeMedia("m1");
	await expect(session.closeMedia("m1")).rejects.toMatchObject({
		code: "media-source-unreadable",
	});
	await expect(session.updateMediaMetadata("m1", {})).rejects.toMatchObject({
		code: "media-source-unreadable",
	});
	await session.releaseFrame("frame-1");
});

test("opaque frame handle carries owner version lifetime and compatibility metadata", () => {
	const handle: OpaqueFrameHandle = {
		frameId: "f1",
		ownerProviderId: "org.rimecut.web-codec",
		handleKind: "webgpu-texture",
		handleVersion: 1,
		width: 2,
		height: 2,
		ptsMicroseconds: 0,
		sampleIndex: 0,
		lifetimeToken: "life-1",
		compatibleCapabilities: ["render.compositor/v1"],
		gpuInterop: "webgpu",
	};
	expect(JSON.stringify(handle)).not.toContain("pixels");
});
