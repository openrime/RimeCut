import { DEFAULT_PUBLIC_PROVIDER_SET } from "@rimecut/api/shared";
import {
	parseTimelineEditCommand,
	type CapabilityDescriptor,
	type HeadlessEngine,
	type ProjectTransactionOutcome,
} from "@rimecut/api/headless";
import {
	ProviderCatalog,
	createInMemoryEngine,
	type EditOutcome,
} from "@rimecut/api/headless/host";
import {
	createWebCodecProviderFactory,
	createWebGpuProviderFactory,
} from "@rimecut/provider-web-codec";
import {
	createWebOnnxCpuRuntimeProviderFactory,
	createWebOnnxRuntimeProviderFactory,
} from "@rimecut/provider-rimeflow-webonnx-base";
import { createGyroProviderFactories } from "@rimecut/provider-gyro";
import { createPanoramaDirectProviderFactory } from "@rimecut/provider-panorama-direct";
import { createWorkerTrackingProviderFactories } from "./worker-tracking-providers";
export { createWorkerTrackingProviderFactories } from "./worker-tracking-providers";
import { createWorkerExportJob } from "./worker-exporter";
import type { ExportAudioFactory } from "./export-audio";

export async function createWorkerHostEngine(
	options: { readonly createExportAudio?: ExportAudioFactory } = {},
): Promise<HeadlessEngine> {
	const providers = new Map<string, string[]>();
	for (const entry of DEFAULT_PUBLIC_PROVIDER_SET) {
		const ids = providers.get(entry.capability) ?? [];
		if (!ids.includes(entry.providerId)) ids.push(entry.providerId);
		providers.set(entry.capability, ids);
	}
	const capabilities: CapabilityDescriptor[] = [...providers].map(
		([capability, providerIds]) => ({ capability, providers: providerIds }),
	);
	const catalog = new ProviderCatalog();
	catalog.register(createWebCodecProviderFactory("web"));
	catalog.register(createWebGpuProviderFactory());
	catalog.register(createWebOnnxRuntimeProviderFactory());
	catalog.register(createWebOnnxCpuRuntimeProviderFactory());
	for (const factory of createGyroProviderFactories()) {
		catalog.register(factory);
	}
	catalog.register(createPanoramaDirectProviderFactory());
	for (const factory of createWorkerTrackingProviderFactories()) {
		if (!catalog.register(factory)) continue;
		const { providerId, capability } = factory.descriptor;
		const existing = capabilities.find(
			(entry) => entry.capability === capability,
		);
		if (existing) {
			if (!existing.providers.includes(providerId)) {
				capabilities[capabilities.indexOf(existing)] = {
					capability,
					providers: [...existing.providers, providerId],
				};
			}
		} else {
			capabilities.push({ capability, providers: [providerId] });
		}
	}
	const {
		executeTimelineEditJson,
		executeProjectTransactionJson,
		reapplyProjectDocumentDeltaJson,
	} = await import("rimecut-wasm");
	if (
		typeof executeTimelineEditJson !== "function" ||
		typeof executeProjectTransactionJson !== "function" ||
		typeof reapplyProjectDocumentDeltaJson !== "function"
	) {
		throw new Error(
			"Installed rimecut-wasm does not support canonical timeline and project transactions",
		);
	}
	return createInMemoryEngine({
		exportJobFactory: (context) =>
			createWorkerExportJob(context, options.createExportAudio),
		capabilities,
		projectTransactionExecutor: async (document, payload) =>
			JSON.parse(
				executeProjectTransactionJson(
					JSON.stringify(document),
					JSON.stringify(payload),
				),
			) as ProjectTransactionOutcome,
		projectTransactionHistoryExecutor: async (document, delta, direction) =>
			JSON.parse(
				reapplyProjectDocumentDeltaJson(
					JSON.stringify(document),
					JSON.stringify(delta),
					direction,
				),
			) as ProjectTransactionOutcome,
		editExecutor: async (document, command) => {
			if (!parseTimelineEditCommand(command))
				return {
					status: "rejected",
					reason: "payload-invalid",
					detail: "invalid timeline edit command",
				};
			return JSON.parse(
				executeTimelineEditJson(
					JSON.stringify(document),
					JSON.stringify(command),
				),
			) as EditOutcome;
		},
		providerCatalog: catalog,
		publicFallback: Object.fromEntries(
			DEFAULT_PUBLIC_PROVIDER_SET.map(({ capability, providerId }) => [
				capability,
				providerId,
			]),
		),
		platform: "web",
	});
}
