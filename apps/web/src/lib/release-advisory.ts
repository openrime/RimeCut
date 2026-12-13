export interface ReleaseAdvisoryConfig {
	endpoint: string;
	releaseBaseUrl: string;
	builtAt: number;
	platform: string;
}
export interface ReleaseNotice {
	version: string;
	pub_date: string;
	tag: string;
	platforms: string[];
}

function versionBase(version: string): number[] | null {
	const match =
		/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+)?$/.exec(
			version,
		);
	if (!match) return null;
	const base = match.slice(1, 4).map(Number);
	return base.every(Number.isSafeInteger) ? base : null;
}

/** Remote metadata chooses a validated tag, never a URL or executable. */
export function releaseOffer(
	raw: unknown,
	config: ReleaseAdvisoryConfig,
	currentVersion: string,
): { version: string; url: string } | null {
	if (typeof raw !== "object" || !raw)
		throw new Error("invalid release metadata");
	const value = raw as Partial<ReleaseNotice>;
	const current = versionBase(currentVersion);
	const next =
		typeof value.version === "string" ? versionBase(value.version) : null;
	if (
		typeof value.version !== "string" ||
		!next ||
		!current ||
		typeof value.tag !== "string" ||
		!/^(?:v\d+\.\d+\.\d+-[0-9A-Za-z-]+|(?:daily|build)-\d{12})$/.test(
			value.tag,
		) ||
		typeof value.pub_date !== "string" ||
		!Number.isFinite(Date.parse(value.pub_date)) ||
		!Array.isArray(value.platforms) ||
		!value.platforms.every((platform) => typeof platform === "string")
	)
		throw new Error("invalid release metadata");
	if (!value.platforms.includes(config.platform)) return null;
	let baseOrder = 0;
	for (let i = 0; i < 3; i++) {
		if (next[i] !== current[i]) {
			baseOrder = next[i] > current[i] ? 1 : -1;
			break;
		}
	}
	if (
		baseOrder < 0 ||
		value.version === currentVersion ||
		(baseOrder === 0 && Date.parse(value.pub_date) <= config.builtAt * 1000)
	)
		return null;
	const base = new URL(config.releaseBaseUrl);
	if (
		!["https:", "http:"].includes(base.protocol) ||
		base.username ||
		base.password ||
		base.search ||
		base.hash
	)
		throw new Error("invalid release page configuration");
	return {
		version: value.version,
		url: `${base.href.replace(/\/$/, "")}/${encodeURIComponent(value.tag)}`,
	};
}
