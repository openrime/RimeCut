export interface FeatureDependency {
	readonly id: string;
	readonly requires: readonly string[];
}

export function resolveFeatureOrder<T extends FeatureDependency>(
	features: readonly T[],
	alreadyLoaded: ReadonlySet<string> = new Set(),
): { ordered: T[]; blocked: T[] } {
	const loaded = new Set(alreadyLoaded);
	let pending = [...features];
	const ordered: T[] = [];
	let madeProgress = true;
	while (pending.length > 0 && madeProgress) {
		madeProgress = false;
		const blocked: T[] = [];
		for (const feature of pending) {
			if (feature.requires.some((id) => !loaded.has(id))) {
				blocked.push(feature);
				continue;
			}
			ordered.push(feature);
			loaded.add(feature.id);
			madeProgress = true;
		}
		pending = blocked;
	}
	return { ordered, blocked: pending };
}
