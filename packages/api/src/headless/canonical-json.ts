/** Canonical JSON with recursively sorted object keys (RFC 8785 subset). */
export function canonicalJsonStringify(value: unknown): string {
	return JSON.stringify(canonicalize(value));
}

function canonicalize(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(canonicalize);
	if (!value || typeof value !== "object") return value;
	const source = value as Readonly<Record<string, unknown>>;
	const sorted: Record<string, unknown> = {};
	for (const key of Object.keys(source).sort()) {
		const child = source[key];
		if (child !== undefined) sorted[key] = canonicalize(child);
	}
	return sorted;
}
