import type {
	MediaSource,
	SourceAdmissionResult as PluginSourceAdmissionResult,
} from "@rimecut/api";
import { injectionDispatcher } from "@/lib/plugins/dispatcher";
import { generateUUID } from "@/utils/id";
import type { MediaRejectionItem } from "@/stores/media-admission-store";
import { useMediaAdmissionStore } from "@/stores/media-admission-store";
import type { EditorCore } from "@/core";
import * as mediaProcessing from "@/lib/media/processing";
import { toast } from "sonner";
import { createSourceReader } from "./source-reader";

export type SourceAdmissionResult = Omit<
	PluginSourceAdmissionResult,
	"rejection"
> & { rejection?: MediaRejectionItem };

let validatedSources = new WeakSet<object>();

export function clearValidatedSources(): void {
	validatedSources = new WeakSet<object>();
}

injectionDispatcher.subscribe(() => {
	clearValidatedSources();
});

export function markSourceValidated(source: object): void {
	validatedSources.add(source);
}

export function isSourceValidated(source: unknown): boolean {
	return (
		typeof source === "object" &&
		source !== null &&
		validatedSources.has(source)
	);
}

export async function checkMediaAdmission(
	source: MediaSource,
): Promise<SourceAdmissionResult> {
	const reader = createSourceReader(source);
	if (isSourceValidated(source) && !reader.prepareTelemetry) {
		return { claimed: true, admitted: true };
	}

	let fileName = "file";
	let sourcePath: string | undefined;
	let isWebFile = false;

	switch (source.kind) {
		case "file":
			fileName = source.file.name;
			isWebFile = true;
			break;
		case "native-path":
		case "app-container-path":
			sourcePath = source.path;
			fileName = source.path.split(/[/\\]/).pop() || source.path;
			break;
		case "content-uri":
			sourcePath = source.uri;
			fileName =
				source.displayName || source.uri.split(/[/\\]/).pop() || source.uri;
			break;
	}

	const results = await injectionDispatcher.dispatchAsync(
		"media.sourceAdmission",
		{
			source,
			reader,
			fileName,
		},
	);

	const claimedResult = results.find((r) => r?.claimed);
	if (claimedResult) {
		if (!claimedResult.admitted) {
			const raw = claimedResult.rejection;
			const rejection: MediaRejectionItem = {
				...raw,
				id: raw?.id || generateUUID(),
				fileName: raw?.fileName || fileName,
				sourcePath: raw?.sourcePath || sourcePath,
				isWebFile: raw?.isWebFile ?? isWebFile,
				status: raw?.status || "invalid",
				detectedVersion: claimedResult.detectedVersion ?? raw?.detectedVersion,
				supportedVersion:
					claimedResult.supportedVersion ?? raw?.supportedVersion,
				cause: raw?.cause || "Media failed admission check",
				repair: raw?.repair,
			};
			return {
				claimed: true,
				admitted: false,
				rejection,
				detectedVersion: claimedResult.detectedVersion,
				supportedVersion: claimedResult.supportedVersion,
			};
		}
		markSourceValidated(source);
		return {
			claimed: true,
			admitted: true,
			detectedVersion: claimedResult.detectedVersion,
			supportedVersion: claimedResult.supportedVersion,
		};
	}

	// Unclaimed sources: do NOT cache in validatedSources to preserve newly registered policy lifecycle.
	return { claimed: false, admitted: true };
}

const inFlightRepairs = new Map<string, Promise<boolean>>();

/**
 * Executes a trusted provider repair action for a rejected media notice.
 * Re-runs admission check, processes through normal media pipeline, and persists
 * to the active project using MediaManager.
 */
export async function executeMediaRepair({
	item,
	editor,
}: {
	item: MediaRejectionItem;
	editor: {
		project: { getActiveOrNull: () => { metadata: { id: string } } | null };
		media: Pick<EditorCore["media"], "addMediaAsset">;
	};
}): Promise<boolean> {
	const repair = item.repair;
	if (!repair) {
		return false;
	}

	// Dynamic lookup: existing in-flight promise suppresses duplicate executions
	const existingPromise = inFlightRepairs.get(item.id);
	if (existingPromise) {
		return existingPromise;
	}

	const store = useMediaAdmissionStore.getState();
	if (store.busyIds[item.id]) {
		return false;
	}

	// Capture active project ID at start to prevent wrong-project insertion
	const startProjectId = editor.project.getActiveOrNull()?.metadata.id;
	if (!startProjectId) {
		store.setError({
			id: item.id,
			error: "No active project available for media import.",
		});
		return false;
	}

	const promise = Promise.resolve().then(async (): Promise<boolean> => {
		store.setBusy({ id: item.id, busy: true });
		store.setError({ id: item.id });

		try {
			// 1. Invoke provider repair callback (returns MediaSource or MediaRepairResult)
			const repairResult = await repair.run();
			const repairedSource: MediaSource =
				"kind" in repairResult ? repairResult : repairResult.source;
			const diagnostics: string | undefined =
				"diagnostics" in repairResult ? repairResult.diagnostics : undefined;

			if (diagnostics) {
				store.setDiagnostics({ id: item.id, diagnostics });
			}

			// 2. Re-run admission check on repaired source
			const admission = await checkMediaAdmission(repairedSource);
			if (!admission.admitted) {
				const reason =
					admission.rejection?.cause ||
					"Repaired media failed admission check.";
				store.setError({ id: item.id, error: reason });
				return false;
			}

			// 3. Project race check: prevent wrong-project insertion if active project changed
			const activeProjectBeforeProcess =
				editor.project.getActiveOrNull()?.metadata.id;
			if (
				!activeProjectBeforeProcess ||
				activeProjectBeforeProcess !== startProjectId
			) {
				store.setError({
					id: item.id,
					error:
						"Active project changed during conversion. Converted media was not imported.",
				});
				return false;
			}

			// 4. Normal media import source processing
			// ponytail: reuse existing processMediaAssets normal pipeline
			const processedAssets = await mediaProcessing.processMediaAssets({
				sources: [repairedSource],
			});

			if (processedAssets.length === 0) {
				store.setError({
					id: item.id,
					error: "Failed to process repaired media source.",
				});
				return false;
			}

			// 5. Final project race check before persisting to project storage
			const activeProjectBeforeSave =
				editor.project.getActiveOrNull()?.metadata.id;
			if (
				!activeProjectBeforeSave ||
				activeProjectBeforeSave !== startProjectId
			) {
				store.setError({
					id: item.id,
					error:
						"Active project changed during conversion. Converted media was not imported.",
				});
				return false;
			}

			// 6. Normal MediaManager persistence for returned source
			let allSaved = true;
			for (const asset of processedAssets) {
				const saved = await editor.media.addMediaAsset({
					projectId: startProjectId,
					asset,
				});
				if (!saved) {
					allSaved = false;
				}
			}

			if (!allSaved) {
				store.setError({
					id: item.id,
					error: "Failed to save repaired asset to project.",
				});
				return false;
			}

			// 7. Success: remove ONLY repaired item
			store.removeRejection(item.id);
			toast.success(`Imported ${item.fileName}`, { description: diagnostics });
			return true;
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			store.setError({ id: item.id, error: message });
			return false;
		} finally {
			if (
				useMediaAdmissionStore
					.getState()
					.rejections.some((r) => r.id === item.id)
			) {
				store.setBusy({ id: item.id, busy: false });
			}
			inFlightRepairs.delete(item.id);
		}
	});

	inFlightRepairs.set(item.id, promise);
	return promise;
}
