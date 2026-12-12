import type { TemplateAsset, ResolvedAsset } from "./types";

export class AssetResolver {
	private cache = new Map<string, ResolvedAsset>();

	async resolveAssets(assets: TemplateAsset[]): Promise<ResolvedAsset[]> {
		const results: ResolvedAsset[] = [];

		for (const asset of assets) {
			const cached = this.cache.get(asset.id);
			if (cached) {
				results.push(cached);
				continue;
			}

			const resolved = await this.resolveAsset(asset);
			if (resolved) {
				this.cache.set(asset.id, resolved);
				results.push(resolved);
			}
		}

		return results;
	}

	isAssetAvailable(asset: TemplateAsset): boolean {
		if (this.cache.has(asset.id)) return true;
		if (asset.embedded) return true;
		if (asset.url?.startsWith("/")) return true;
		return false;
	}

	getCacheSize(): number {
		return this.cache.size;
	}

	clearCache(): void {
		for (const resolved of this.cache.values()) {
			if (resolved.objectUrl) {
				URL.revokeObjectURL(resolved.objectUrl);
			}
		}
		this.cache.clear();
	}

	private async resolveAsset(
		asset: TemplateAsset,
	): Promise<ResolvedAsset | null> {
		if (asset.embedded) {
			return {
				id: asset.id,
				type: asset.type,
				dataUri: asset.embedded,
			};
		}

		if (asset.url?.startsWith("/")) {
			if (asset.type === "font") {
				await this.loadFont(asset);
			}
			return {
				id: asset.id,
				type: asset.type,
				dataUri: asset.url,
			};
		}

		if (asset.url) {
			try {
				const response = await fetch(asset.url);
				const blob = await response.blob();
				const objectUrl = URL.createObjectURL(blob);

				if (asset.type === "font") {
					await this.loadFontFromUrl(asset.name, objectUrl);
				}

				return {
					id: asset.id,
					type: asset.type,
					objectUrl,
				};
			} catch {
				return null;
			}
		}

		return null;
	}

	private async loadFont(asset: TemplateAsset): Promise<void> {
		if (!asset.url) return;
		try {
			const font = new FontFace(asset.name, `url(${asset.url})`);
			await font.load();
			document.fonts.add(font);
		} catch {
			// font loading is best-effort
		}
	}

	private async loadFontFromUrl(name: string, url: string): Promise<void> {
		try {
			const font = new FontFace(name, `url(${url})`);
			await font.load();
			document.fonts.add(font);
		} catch {
			// font loading is best-effort
		}
	}
}
