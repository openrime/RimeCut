import { create } from "zustand";
import { IndexedDBAdapter } from "@/services/storage/indexeddb-adapter";
import type { LutEntry } from "@/lib/luts/catalog";
import {
	createCubeLutAsset,
	deleteLutAsset,
	loadProjectLutAssets,
} from "@/lib/luts/assets";
import type { TProject } from "@/lib/project/types";

export interface CustomLutData {
	id: string;
	name: string;
	dataUrl: string;
	createdAt: number;
	format?: "png-2d";
}

interface CustomLutsState {
	customLuts: LutEntry[];
	isLoading: boolean;
	loadCustomLuts: (projectId?: string) => Promise<void>;
	addCustomLut: (file: File, projectId: string) => Promise<void>;
	removeCustomLut: (
		id: string,
		projectId: string,
		project?: TProject,
	) => Promise<void>;
}

const adapter = new IndexedDBAdapter<CustomLutData>(
	"video-editor-custom-luts",
	"luts",
	1,
);

export const useCustomLutsStore = create<CustomLutsState>((set, get) => ({
	customLuts: [],
	isLoading: true,

	loadCustomLuts: async (projectId) => {
		try {
			const [data, projectAssets] = await Promise.all([
				adapter.getAll(),
				projectId ? loadProjectLutAssets({ projectId }) : Promise.resolve([]),
			]);
			data.sort((a, b) => b.createdAt - a.createdAt);
			const customLuts: LutEntry[] = data.map((item) => ({
				id: item.id,
				name: item.name,
				path: item.dataUrl,
				category: "custom",
				format: item.format ?? "png-2d",
			}));
			customLuts.push(
				...projectAssets.map((item) => ({
					id: item.id,
					name: item.name,
					path: `lut3d:${item.id}`,
					category: "custom" as const,
					format: item.format,
					projectId: item.projectId,
				})),
			);
			set({ customLuts, isLoading: false });
		} catch (error) {
			console.error("Failed to load custom LUTs", error);
			set({ isLoading: false });
		}
	},

	addCustomLut: async (file, projectId) => {
		try {
			if (file.name.toLowerCase().endsWith(".cube")) {
				await createCubeLutAsset({ projectId, file });
				await get().loadCustomLuts(projectId);
				return;
			}
			if (!file.name.toLowerCase().endsWith(".png"))
				throw new Error("Only PNG and .cube LUT files are supported");

			const { promise, resolve, reject } = Promise.withResolvers<string>();
			const reader = new FileReader();
			reader.onload = () => resolve(reader.result as string);
			reader.onerror = () => reject(reader.error);
			reader.readAsDataURL(file);
			const dataUrl = await promise;
			const id = `lut_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`;
			const name = file.name.replace(/\.png$/i, "");
			await adapter.set(id, {
				id,
				name,
				dataUrl,
				createdAt: Date.now(),
				format: "png-2d",
			});
			await get().loadCustomLuts(projectId);
		} catch (error) {
			console.error("Failed to add custom LUT", error);
			throw error;
		}
	},

	removeCustomLut: async (id, projectId, project) => {
		try {
			if (id.startsWith("lut-")) {
				await deleteLutAsset({ projectId, id, project });
			} else {
				await adapter.remove(id);
			}
			await get().loadCustomLuts(projectId);
		} catch (error) {
			console.error("Failed to remove custom LUT", error);
			throw error;
		}
	},
}));
