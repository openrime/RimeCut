import { afterEach, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import {
	clearPanoramaRuntimeTelemetry,
	reportPanoramaRuntimeTelemetry,
	getPanoramaRuntimeTelemetrySnapshot,
} from "@rimecut/panorama-contract";
import { createWorkerHeadlessEngine } from "@/lib/headless/worker-adapter";
import { I18nProvider, loadBundle } from "@/lib/i18n";
import { StaticEmaTelemetryOverlay } from "./static-ema-telemetry-overlay";

const EMA_TELEMETRY_FALLBACK_BUNDLE = {
	"editor.panels.preview.ema_telemetry.center": "EMA center",
	"editor.panels.preview.ema_telemetry.edge": "edge",
	"editor.panels.preview.ema_telemetry.activity": "activity",
	"editor.panels.preview.ema_telemetry.off": "EMA off",
	"editor.panels.preview.ema_telemetry.unknown": "Unknown",
};

afterEach(() => clearPanoramaRuntimeTelemetry());

test("renders Worker runtime telemetry as center and edge EMA values", async () => {
	let onmessage: ((event: MessageEvent) => void) | null = null;
	const worker = {
		get onmessage() {
			return onmessage;
		},
		set onmessage(value: ((event: MessageEvent) => void) | null) {
			onmessage = value;
		},
		onerror: null as Worker["onerror"],
		onmessageerror: null as Worker["onmessageerror"],
		postMessage(message: { id: number; method: string }) {
			if (message.method === "listCapabilities") {
				queueMicrotask(() =>
					onmessage?.({
						data: { kind: "response", id: message.id, ok: true, value: [] },
					} as MessageEvent),
				);
			}
		},
	} as unknown as Worker;
	const telemetry = {
		previewSessionId: "preview-attachment",
		providerId: "org.example.panorama-provider",
		channel: "temporal-ema",
		instanceKey: "scene:clip",
		surfaceId: "preview",
		frameIndex: 42,
		ptsUs: 1_400_000,
		values: {
			mode: "nn-features",
			emaApplied: true,
			activity: 0.25,
			dtMs: 33.333,
			seamAlpha: 0.0521,
			outerAlpha: 0.0456,
			decision: "Candidate",
		},
	} as const;

	await createWorkerHeadlessEngine(worker);
	worker.onmessage?.({
		data: { kind: "panorama-runtime-telemetry", telemetry },
	} as MessageEvent);

	const enBundle = {
		...EMA_TELEMETRY_FALLBACK_BUNDLE,
		...(await loadBundle("en", "editor.panels")),
	};
	const html = renderToStaticMarkup(
		<I18nProvider initialLocale="en" initialBundles={{ en: enBundle }}>
			<StaticEmaTelemetryOverlay
				previewSessionId="preview-attachment"
				frames={[
					{
						previewSessionId: "preview-attachment",
						surfaceId: "preview",
						frameIndex: 42,
						instanceKey: "scene:clip",
						sourcePtsUs: 1_400_000,
					},
				]}
			/>
		</I18nProvider>,
	);
	expect(html).toContain("EMA center 0.052");
	expect(html).toContain("edge 0.046");
	expect(html).toContain("activity 0.250");
	expect(html).toContain("Candidate");
});

test("does not render a sample from another instance, surface, or frame", async () => {
	const telemetry = {
		previewSessionId: "preview-attachment",
		providerId: "org.example.panorama-provider",
		channel: "temporal-ema",
		instanceKey: "old:clip",
		surfaceId: "thumbnail",
		frameIndex: 2,
		ptsUs: 1_400_000,
		values: { mode: "nn-features", decision: "Candidate" },
	} as const;
	const worker = {
		onmessage: null as ((event: MessageEvent) => void) | null,
		onerror: null as Worker["onerror"],
		onmessageerror: null as Worker["onmessageerror"],
		postMessage(message: { id: number; method: string }) {
			if (message.method === "listCapabilities") {
				queueMicrotask(() =>
					worker.onmessage?.({
						data: { kind: "response", id: message.id, ok: true, value: [] },
					} as MessageEvent),
				);
			}
		},
	} as unknown as Worker;
	await createWorkerHeadlessEngine(worker);
	worker.onmessage?.({
		data: { kind: "panorama-runtime-telemetry", telemetry },
	} as MessageEvent);

	const html = renderToStaticMarkup(
		<StaticEmaTelemetryOverlay
			frames={[{ instanceKey: "current:clip", sourcePtsUs: 1_400_000 }]}
		/>,
	);
	expect(html).toBe("");
});

const currentFrame = {
	previewSessionId: "current-preview",
	instanceKey: "scene:clip",
	surfaceId: "__scene:27:",
	frameIndex: 42,
	sourcePtsUs: 1_400_000,
} as const;

function currentTelemetry() {
	return {
		previewSessionId: currentFrame.previewSessionId,
		providerId: "test-provider",
		channel: "temporal-ema",
		instanceKey: currentFrame.instanceKey,
		surfaceId: currentFrame.surfaceId,
		frameIndex: currentFrame.frameIndex,
		ptsUs: currentFrame.sourcePtsUs,
		values: { mode: "nn-features", decision: "Current" },
	};
}

test.each([
	{ previewSessionId: "old-preview" },
	{ surfaceId: "__scene:other:" },
	{ instanceKey: "other:clip" },
	{ frameIndex: 41 },
	{ ptsUs: 1_399_999 },
])("rejects telemetry with a different identity field: %j", (difference) => {
	reportPanoramaRuntimeTelemetry({ ...currentTelemetry(), ...difference });
	expect(
		renderToStaticMarkup(
			<StaticEmaTelemetryOverlay
				previewSessionId="current-preview"
				frames={[currentFrame]}
			/>,
		),
	).toBe("");
});

test("matches the real scoped surface and clears only the retired preview", () => {
	reportPanoramaRuntimeTelemetry(currentTelemetry());
	reportPanoramaRuntimeTelemetry({
		...currentTelemetry(),
		previewSessionId: "old-preview",
		values: { mode: "nn-features", decision: "Old" },
	});
	const markup = () =>
		renderToStaticMarkup(
			<StaticEmaTelemetryOverlay
				previewSessionId="current-preview"
				frames={[currentFrame]}
			/>,
		);
	expect(markup()).toContain("Current");
	expect(markup()).not.toContain("Old");
	clearPanoramaRuntimeTelemetry("old-preview");
	expect(getPanoramaRuntimeTelemetrySnapshot()).toHaveLength(1);
	expect(markup()).toContain("Current");
	clearPanoramaRuntimeTelemetry("current-preview");
	expect(markup()).toBe("");
});
