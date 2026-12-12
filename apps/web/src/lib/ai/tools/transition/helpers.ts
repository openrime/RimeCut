import { transitionsRegistry } from "@/lib/transitions";

export function resolveTransitionType(
	input: string,
): { type: string; name: string } | null {
	if (transitionsRegistry.has(input)) {
		const d = transitionsRegistry.get(input);
		return { type: d.type, name: d.name };
	}
	const kebab = input.toLowerCase().replace(/\s+/g, "-");
	const prefixed = `transition-${kebab}`;
	if (transitionsRegistry.has(prefixed)) {
		const d = transitionsRegistry.get(prefixed);
		return { type: d.type, name: d.name };
	}
	const all = transitionsRegistry.getAll();
	const lower = input.toLowerCase();
	const byName = all.find((d) => d.name.toLowerCase() === lower);
	if (byName) return { type: byName.type, name: byName.name };
	const byPartial = all.find(
		(d) =>
			d.name.toLowerCase().includes(lower) ||
			d.keywords.some((k) => k.includes(lower)),
	);
	if (byPartial) return { type: byPartial.type, name: byPartial.name };
	return null;
}
