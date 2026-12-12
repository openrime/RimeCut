// Parser validation stays in the Public Rust/WASM API; no TS grammar duplicate.
import { coreWasmBindings } from "@/services/renderer/compositor/wasm-compositor";
import { storageService } from "@/services/storage/service";
import type { LutAssetData } from "@/services/storage/types";
import { generateUUID } from "@/utils/id";

function validateCubeLut(data: Uint8Array): void {
	const validate = coreWasmBindings.validateCubeLut;
	if (!validate)
		throw new Error("Cube LUT WASM parser is unavailable; rebuild WASM");
	validate(data);
}
export interface ProjectLutAsset extends LutAssetData {
	projectId: string;
	data: Uint8Array;
}

const assetsByProject = new Map<string, Map<string, ProjectLutAsset>>();
const assetsById = new Map<string, ProjectLutAsset>();
const loadingProjects = new Map<string, Promise<ProjectLutAsset[]>>();

function remember(asset: ProjectLutAsset): ProjectLutAsset {
	let projectAssets = assetsByProject.get(asset.projectId);
	if (!projectAssets) {
		projectAssets = new Map();
		assetsByProject.set(asset.projectId, projectAssets);
	}
	projectAssets.set(asset.id, asset);
	assetsById.set(asset.id, asset);
	return asset;
}

async function sha256Hex(data: Uint8Array): Promise<string> {
	const ownedBytes = Uint8Array.from(data);
	const digest = await crypto.subtle.digest("SHA-256", ownedBytes.buffer);
	return Array.from(new Uint8Array(digest), (byte) =>
		byte.toString(16).padStart(2, "0"),
	).join("");
}

async function materializeLutAsset({
	projectId,
	metadata,
	file,
}: {
	projectId: string;
	metadata: LutAssetData;
	file: File;
}): Promise<ProjectLutAsset> {
	const data = new Uint8Array(await file.arrayBuffer());
	validateCubeLut(data);
	if (data.byteLength !== metadata.byteLength)
		throw new Error(`LUT asset ${metadata.id} has an invalid byte length`);
	if ((await sha256Hex(data)) !== metadata.sha256)
		throw new Error(`LUT asset ${metadata.id} failed its SHA-256 check`);
	return remember({ ...metadata, projectId, data });
}

export async function createCubeLutAsset({
	projectId,
	file,
}: {
	projectId: string;
	file: File;
}): Promise<ProjectLutAsset> {
	if (!projectId) throw new Error("A project is required to import a LUT");
	if (!file.name.toLowerCase().endsWith(".cube"))
		throw new Error("Expected a .cube LUT file");
	const data = new Uint8Array(await file.arrayBuffer());
	validateCubeLut(data);
	const createdAt = Date.now();
	const metadata: LutAssetData = {
		id: `lut-${generateUUID()}`,
		name: file.name.replace(/\.cube$/i, ""),
		format: "cube-3d",
		byteLength: data.byteLength,
		sha256: await sha256Hex(data),
		createdAt,
	};
	await storageService.saveLutAsset({ projectId, lutAsset: metadata, file });
	return remember({ ...metadata, projectId, data });
}

export async function loadProjectLutAssets({
	projectId,
}: {
	projectId: string;
}): Promise<ProjectLutAsset[]> {
	const cached = assetsByProject.get(projectId);
	if (cached) return [...cached.values()];
	let pending = loadingProjects.get(projectId);
	if (!pending) {
		const nextPending = storageService
			.loadAllLutAssets({ projectId })
			.then(async (stored) => {
				const assets: ProjectLutAsset[] = [];
				for (const { metadata, file } of stored) {
					try {
						assets.push(
							await materializeLutAsset({ projectId, metadata, file }),
						);
					} catch (error) {
						console.error(`Failed to load project LUT ${metadata.id}`, error);
					}
				}
				return assets;
			})
			.finally(() => loadingProjects.delete(projectId));
		loadingProjects.set(projectId, nextPending);
		pending = nextPending;
	}
	return pending;
}

export async function loadLutAsset({
	projectId,
	id,
}: {
	projectId: string;
	id: string;
}): Promise<ProjectLutAsset | null> {
	const cached = assetsByProject.get(projectId)?.get(id);
	if (cached) return cached;
	const stored = await storageService.loadLutAsset({ projectId, id });
	return stored ? materializeLutAsset({ projectId, ...stored }) : null;
}

export function getCachedLutAssetById(id: string): ProjectLutAsset | undefined {
	return assetsById.get(id);
}

export async function deleteLutAsset({
	projectId,
	id,
	project,
}: {
	projectId: string;
	id: string;
	project?: Parameters<typeof storageService.deleteLutAsset>[0]["project"];
}): Promise<void> {
	await storageService.deleteLutAsset({ projectId, id, project });
	const asset = assetsByProject.get(projectId)?.get(id);
	assetsByProject.get(projectId)?.delete(id);
	if (assetsById.get(id) === asset) assetsById.delete(id);
}

export function releaseProjectLutAssets(projectId: string): void {
	const assets = assetsByProject.get(projectId);
	if (assets) {
		for (const [id, asset] of assets) {
			if (assetsById.get(id) === asset) assetsById.delete(id);
		}
	}
	assetsByProject.delete(projectId);
}
