import { expect, test } from "bun:test";
import type { ProjectDocument } from "@rimecut/api/headless";
import { projectToHeadlessDocument } from "./project-document-adapter";
import type { TProject } from "@/lib/project/types";

const project = {
	metadata: {
		id: "p1",
		name: "P1",
		thumbnail: "data:image/png;base64,PIXELS",
		duration: 10,
		createdAt: new Date(0),
		updatedAt: new Date(1000),
	},
	settings: {
		fps: { numerator: 30, denominator: 1 },
		canvasSize: { width: 1920, height: 1080 },
		background: { type: "color", color: "#000" },
	},
	projectSchemaVersion: 2,
	providers: {},
	providerConfig: {},
	scenes: [],
	currentSceneId: "",
	version: 1,
} as unknown as TProject;

test("project adapter emits data-only document without thumbnail pixels", async () => {
	const document = await projectToHeadlessDocument(project, "web", [
		{
			id: "media-1",
			name: "clip.mp4",
			type: "video",
			size: 1024,
			lastModified: 0,
			source: { kind: "native-path", path: "media-1" },
			gyro: {
				hasImu: false,
				hasQuaternions: true,
				sampleRate: 1000,
				sampleCount: 35020,
				imuDataRef: "media-1",
			},
			panoramic: undefined,
		},
	]);
	expect(document.projectId).toBe("p1");
	expect(document.metadata.host.platform).toBe("web");
	expect(JSON.stringify(document)).not.toContain("data:image");
	expect(document.revision.hash).toHaveLength(64);
	expect(document.media?.[0]).toEqual({
		mediaId: "media-1",
		descriptorVersion: 1,
		source: { version: 1, kind: "native-path", locator: "media-1" },
		metadata: {
			name: "clip.mp4",
			type: "video",
			size: 1024,
			lastModified: 0,
			gyro: {
				hasImu: false,
				hasQuaternions: true,
				sampleRate: 1000,
				sampleCount: 35020,
				imuDataRef: "media-1",
			},
		},
	});
});

test("project adapter carries canonical selections with provider-id-keyed config", async () => {
	const config = {
		schemaVersion: 2,
		data: { threshold: 0.5, opaque: { nested: true } },
	};
	const document = await projectToHeadlessDocument(
		{
			...project,
			providers: {
				"compute.tracking.detect/v1": {
					providerId: "com.rimecut.tracking-yolov8n",
					capabilityVersion: "v1",
				},
				"compute.tracking.track/v1": {
					providerId: "com.rimecut.tracking-yolov8n",
					capabilityVersion: "v1",
				},
			},
			providerConfig: { "com.rimecut.tracking-yolov8n": config },
		} as TProject,
		"web",
	);
	// Authored locks are preserved (no invented drop), identities are
	// canonical, and the full opaque config rides on the selection.
	expect(document.providers["compute.tracking.detect/v1"]).toEqual({
		providerId: "org.rimecut.tracking-yolov8n",
		capabilityVersion: "v1",
		config,
	});
	expect(document.providers["compute.tracking.track/v1"]).toEqual({
		providerId: "org.rimecut.tracking-yolov8n",
		capabilityVersion: "v1",
		config,
	});
});

test("canonical bundle identity is normalized while revision and config stay intact", async () => {
	const config = { schemaVersion: 1, data: { label: "kept" } };
	const bundleDocument: ProjectDocument = {
		projectId: "p1",
		schemaVersion: 2,
		revision: { counter: 4, hash: "command-hash" },
		metadata: {
			title: "P1",
			createdAtMs: 0,
			updatedAtMs: 1000,
			host: { platform: "web", appVersion: "0.4.0" },
		},
		providers: {
			"compute.tracking.track/v1": {
				providerId: "com.rimecut.tracking-yolov8n",
				capabilityVersion: "v1",
				config,
			},
			"runtime.example/v1": {
				providerId: "com.example.provider",
				capabilityVersion: "v1",
			},
		},
		timeline: {
			durationMicroseconds: 0,
			frameRateNumerator: 30,
			frameRateDenominator: 1,
			sampleRate: 48_000,
			channels: 2,
		},
		media: [
			{ mediaId: "clip", descriptorVersion: 1, metadata: { width: 1920 } },
		],
		scenes: [],
		unknownEnvelope: { keep: true },
	};
	const document = await projectToHeadlessDocument(
		{
			...project,
			// Stale mirrors must not override the canonical checkpoint.
			providers: {
				"compute.gyro.fusion/v1": {
					providerId: "org.rimecut.gyro",
					capabilityVersion: "v1",
				},
			},
			headlessDocumentBundle: {
				bundleVersion: 1,
				document: bundleDocument,
			},
		},
		"macos",
		[
			{
				id: "clip",
				name: "clip.mov",
				type: "video",
				size: 1,
				lastModified: 0,
				videoCodec: "prores",
				source: { kind: "file", file: new File([], "clip.mov") },
			},
		],
	);
	expect(document.providers).toEqual({
		"compute.tracking.track/v1": {
			providerId: "org.rimecut.tracking-yolov8n",
			capabilityVersion: "v1",
			config,
		},
		"runtime.example/v1": {
			providerId: "com.example.provider",
			capabilityVersion: "v1",
		},
	});
	expect(document.revision).toEqual({ counter: 4, hash: "command-hash" });
	expect(document.unknownEnvelope).toEqual({ keep: true });
	expect(document.metadata.host.platform).toBe("macos");
	expect(document.media?.[0]?.metadata).toEqual({
		width: 1920,
		videoCodec: "prores",
	});
});

test("project adapter serializes timeline ticks as integer microseconds", async () => {
	const document = await projectToHeadlessDocument(
		{
			...project,
			metadata: {
				...project.metadata,
				duration: 240000 as TProject["metadata"]["duration"],
			},
		},
		"web",
	);
	expect(document.timeline.durationMicroseconds).toBe(2_000_000);
});
