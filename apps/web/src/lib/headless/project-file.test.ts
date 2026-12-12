import { expect, test } from "bun:test";
import { createInMemoryEngine } from "@rimecut/api/headless/host";
import type { ProjectDocument } from "@rimecut/api/headless/host";
import { captureProjectFile, parseProjectFile } from "./project-file";

const document: ProjectDocument = {
	projectId: "p",
	schemaVersion: 2,
	revision: { counter: 0, hash: "0".repeat(64) },
	metadata: {
		title: "File",
		createdAtMs: 0,
		updatedAtMs: 0,
		host: { platform: "web", appVersion: "0.5.0" },
	},
	providers: {},
	timeline: {
		durationMicroseconds: 0,
		frameRateNumerator: 30,
		frameRateDenominator: 1,
		sampleRate: 48000,
		channels: 2,
	},
	scenes: [],
	media: [
		{
			mediaId: "clip",
			descriptorVersion: 1,
			metadata: { name: "clip.mp4", size: 12 },
			source: {
				version: 1,
				kind: "native-path",
				locator: "C:/private/clip.mp4",
			},
		},
	],
	extraEnvelope: { keep: true },
};

test("snapshot export includes source locators and preserves the session document", async () => {
	const session = await createInMemoryEngine().openSession({ document });
	try {
		const shared = parseProjectFile(
			await captureProjectFile(session, "p", false),
		);
		expect(shared.media?.[0].source).toBeUndefined();
		expect(shared.extraEnvelope).toEqual({ keep: true });
		const withLocators = parseProjectFile(
			await captureProjectFile(session, "p", true),
		);
		expect(withLocators.media?.[0].source).toEqual(document.media?.[0].source);
		expect(withLocators).toEqual(document);
		expect(await session.snapshot()).toEqual(document);
		await expect(captureProjectFile(session, "other")).rejects.toThrow(
			"Session changed",
		);
	} finally {
		await session.dispose();
	}
});

test("locator export resolves legacy media references from this project's stored sources", async () => {
	const legacy: ProjectDocument = {
		...document,
		media: document.media?.map(({ source: _source, ...ref }) => ref),
	};
	const session = await createInMemoryEngine().openSession({
		document: legacy,
	});
	const asset = {
		id: "clip",
		name: "clip.mp4",
		type: "video" as const,
		size: 12,
		lastModified: 0,
		source: { kind: "native-path" as const, path: "D:/media/clip.mp4" },
	};
	try {
		const included = parseProjectFile(
			await captureProjectFile(session, "p", true, [asset]),
		);
		expect(included.media?.[0].source).toEqual({
			version: 1,
			kind: "native-path",
			locator: "D:/media/clip.mp4",
		});
		await expect(captureProjectFile(session, "p", true)).rejects.toThrow(
			"Cannot export media locator: clip",
		);
		const excluded = parseProjectFile(
			await captureProjectFile(session, "p", false),
		);
		expect(excluded.media?.[0].source).toBeUndefined();
		expect(await session.snapshot()).toEqual(legacy);
	} finally {
		await session.dispose();
	}
});

test("runtime media objects are rejected before JSON erases their types", async () => {
	const session = await createInMemoryEngine().openSession({
		document: { ...document, invalid: new Uint8Array([1, 2, 3]) },
	});
	try {
		await expect(captureProjectFile(session, "p")).rejects.toThrow(
			"Runtime objects",
		);
	} finally {
		await session.dispose();
	}
});
