export interface ReleaseAdvisoryConfig {
	endpoint: string;
	releaseBaseUrl: string;
	builtAt: number;
	platform: string;
	downloadBaseUrl?: string | null;
	allowHttp?: boolean;
}
export interface ReleaseNotice {
	version: string;
	pub_date: string;
	tag: string;
	platforms: string[];
	installers?: Record<string, { file: string; size: number; sha256: string }>;
}

function validWindowsInstallerFile(
	tag: string,
	version: string,
	file: string,
): boolean {
	if (!/^[A-Za-z0-9][A-Za-z0-9._-]*\.exe$/.test(file) || file.includes(".."))
		return false;
	if (tag === `v${version}`) return file.endsWith(`_${version}_x64-setup.exe`);
	const timestampMatch = /^(?:daily|build)-(\d{12})$/.exec(tag);
	if (!timestampMatch) return false;
	const lower = file.toLowerCase();
	return (
		lower.includes("setup") &&
		lower.includes("x64") &&
		file.endsWith(`-${timestampMatch[1]}.exe`)
	);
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

/** Installer URLs and local paths remain native-owned; metadata never supplies a URL. */
export function releaseOffer(
	raw: unknown,
	config: ReleaseAdvisoryConfig,
	currentVersion: string,
): { version: string; url: string; canInstall: boolean } | null {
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
	const installer = value.installers?.["windows-x86_64"];
	const allowedProtocols = config.allowHttp ? ["https:", "http:"] : ["https:"];
	let secureDistributor = false;
	if (config.downloadBaseUrl) {
		const downloadBase = new URL(config.downloadBaseUrl);
		const endpointUrl = new URL(config.endpoint);
		secureDistributor =
			allowedProtocols.includes(downloadBase.protocol) &&
			allowedProtocols.includes(endpointUrl.protocol) &&
			(endpointUrl.protocol !== "https:" ||
				downloadBase.protocol === "https:") &&
			!downloadBase.username &&
			!downloadBase.password &&
			!downloadBase.search &&
			!downloadBase.hash &&
			!endpointUrl.username &&
			!endpointUrl.password &&
			!endpointUrl.search &&
			!endpointUrl.hash;
	}
	return {
		version: value.version,
		url: `${base.href.replace(/\/$/, "")}/${encodeURIComponent(value.tag)}`,
		canInstall:
			config.platform === "windows-x86_64" &&
			secureDistributor &&
			Boolean(
				installer &&
					typeof installer.file === "string" &&
					validWindowsInstallerFile(
						value.tag,
						value.version,
						installer.file,
					) &&
					Number.isSafeInteger(installer.size) &&
					installer.size > 0 &&
					installer.size <= 2 * 1024 ** 3 &&
					typeof installer.sha256 === "string" &&
					/^[a-f0-9]{64}$/i.test(installer.sha256),
			),
	};
}
