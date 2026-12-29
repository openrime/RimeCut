import type { MediaAsset } from "@/lib/media/types";

/** Never silently choose one of several same-name or same-prefix assets. */
export function resolveMediaAsset(
	assets: readonly MediaAsset[],
	query: string,
) {
	if (!query?.trim()) return null;
	const exact = assets.find((asset) => asset.id === query);
	if (exact) return exact;
	const prefix = assets.filter((asset) => asset.id.startsWith(query));
	if (prefix.length) return prefix.length === 1 ? prefix[0] : null;
	const names = assets.filter((asset) =>
		asset.name.toLowerCase().includes(query.toLowerCase()),
	);
	return names.length === 1 ? names[0] : null;
}
