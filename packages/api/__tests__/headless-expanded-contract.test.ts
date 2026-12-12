import { expect, test } from "bun:test";
import {
	createInMemoryEngine,
	type ProjectDocument,
} from "../src/headless/host";

const document: ProjectDocument = {
	projectId: "expanded",
	schemaVersion: 2,
	revision: { counter: 0, hash: "0".repeat(64) },
	metadata: {
		title: "expanded",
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

test("revision hashing uses canonical JSON shared with Rust", async () => {
	const session = await createInMemoryEngine().openSession({ document });
	const result = await session.apply({
		kind: "project.update-metadata",
		commandId: "hash-1",
		expectedRevision: 0,
		payload: { title: "X" },
	});
	expect(result.status).toBe("applied");
	if (result.status !== "applied") return;
	expect(result.nextRevision.hash).toBe(
		"a8646665f11e37ad8ec3d380edfe717ecee145ed1926c03d725ba7f228b9ce83",
	);
});
