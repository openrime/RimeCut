import { expect, test } from "bun:test";
import {
	createInMemoryEngine,
	type ProjectDocument,
} from "../src/headless/host";

const document: ProjectDocument = {
	projectId: "surface",
	schemaVersion: 2,
	revision: { counter: 0, hash: "0".repeat(64) },
	metadata: {
		title: "surface",
		createdAtMs: 0,
		updatedAtMs: 0,
		host: { platform: "web", appVersion: "0.4.0" },
	},
	providers: {},
	timeline: {
		durationMicroseconds: 1,
		frameRateNumerator: 30,
		frameRateDenominator: 1,
		sampleRate: 48_000,
		channels: 2,
	},
	scenes: [],
};

test("render requires an attached data-only surface descriptor", async () => {
	const session = await createInMemoryEngine().openSession({ document });
	await session.attachSurface({
		surfaceId: "preview",
		kind: "offscreen-canvas",
		width: 1920,
		height: 1080,
		version: 1,
	});
	const result = await session.render({
		sessionId: session.describe().sessionId,
		surfaceId: "preview",
		timeMicroseconds: 0,
		width: 1920,
		height: 1080,
		sources: [],
	});
	expect(result.surfaceId).toBe("preview");
	await session.detachSurface("preview");
	await expect(
		session.render({
			sessionId: session.describe().sessionId,
			surfaceId: "preview",
			timeMicroseconds: 0,
			width: 1920,
			height: 1080,
			sources: [],
		}),
	).rejects.toMatchObject({ code: "render-failed" });
});
