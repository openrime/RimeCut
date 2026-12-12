import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import type { EditorCore } from "@/core";
import type { MediaAsset } from "@/lib/media/types";
import { injectionDispatcher } from "@/lib/plugins/dispatcher";
import { clearValidatedSources } from "@/lib/media/media-admission";
import { useMediaAdmissionStore } from "@/stores/media-admission-store";
import { storageService } from "@/services/storage/service";
import { MediaManager } from "../media-manager";

describe("MediaManager persisted project restore and admission", () => {
	beforeEach(() => {
		injectionDispatcher.clear();
		clearValidatedSources();
		useMediaAdmissionStore.getState().close();
	});

	afterEach(() => {
		injectionDispatcher.clear();
		clearValidatedSources();
		useMediaAdmissionStore.getState().close();
	});

	test("restores admitted assets normalized, surfaces rejections, and preserves stored data", async () => {
		const deleteSpy = spyOn(
			storageService,
			"deleteMediaAsset",
		).mockResolvedValue();

		const validAsset: MediaAsset = {
			id: "asset-valid",
			name: "clip.mp4",
			type: "video",
			size: 1024,
			lastModified: 1000,
			source: { kind: "native-path", path: "/media/clip.mp4" },
		};

		const rejectedAsset: MediaAsset = {
			id: "asset-rejected",
			name: "old.legacy",
			type: "video",
			size: 2048,
			lastModified: 2000,
			source: { kind: "native-path", path: "/media/old.legacy" },
		};

		spyOn(storageService, "loadAllMediaAssets").mockResolvedValue([
			validAsset,
			rejectedAsset,
		]);

		// Register admission hook
		injectionDispatcher.register({
			featureId: "format-plugin",
			point: "media.sourceAdmission",
			handle: async (ctx) => {
				if (ctx.fileName?.endsWith(".legacy")) {
					return {
						claimed: true,
						admitted: false,
						rejection: {
							status: "transfer-required",
							cause: "Legacy file rejected",
						},
					};
				}
				return { claimed: true, admitted: true };
			},
		});

		// Register normalize hook
		injectionDispatcher.register({
			featureId: "metadata-plugin",
			point: "media.normalizeAsset",
			handle: () => {
				return {
					normalizedByTest: true,
				};
			},
		});

		const manager = new MediaManager({
			project: { getActiveOrNull: () => ({ metadata: { id: "proj-1" } }) },
		} as unknown as EditorCore);
		await manager.loadProjectMedia({ projectId: "proj-1" });

		// 1. Only admitted assets are in the manager
		const assets = manager.getAssets();
		expect(assets).toHaveLength(1);
		expect(assets[0]?.id).toBe("asset-valid");
		expect((assets[0] as Record<string, unknown>).normalizedByTest).toBe(true);

		// 2. Rejection was surfaced to the store
		const storeState = useMediaAdmissionStore.getState();
		expect(storeState.isOpen).toBe(true);
		expect(storeState.rejections).toHaveLength(1);
		expect(storeState.rejections[0]?.cause).toBe("Legacy file rejected");
		expect(storeState.rejections[0]?.status).toBe("transfer-required");

		// 3. Stored project data was NOT deleted
		expect(deleteSpy).not.toHaveBeenCalled();
	});

	test("handles storage load error gracefully without unhandled rejection", async () => {
		const originalError = console.error;
		console.error = () => {};

		spyOn(storageService, "loadAllMediaAssets").mockRejectedValue(
			new Error("Database disk full"),
		);

		const manager = new MediaManager({
			project: { getActiveOrNull: () => ({ metadata: { id: "proj-fail" } }) },
		} as unknown as EditorCore);
		await manager.loadProjectMedia({ projectId: "proj-fail" });

		expect(manager.getAssets()).toHaveLength(0);
		console.error = originalError;
	});
});
