export type NetworkSourceProtocol = "ftp" | "http" | "webdav";

export interface NetworkSourceSummary {
	readonly id: string;
	readonly name: string;
	readonly protocol: NetworkSourceProtocol;
	readonly host: string;
	readonly port: number;
	readonly useTls: boolean;
	readonly basePath: string;
	readonly username: string;
	readonly hasPassword: boolean;
}

export interface SaveNetworkSourceInput {
	readonly id?: string;
	readonly name: string;
	readonly protocol: NetworkSourceProtocol;
	readonly host: string;
	readonly port?: number;
	readonly useTls: boolean;
	readonly basePath: string;
	readonly username: string;
	/**
	 * `undefined` preserves an existing saved password when updating `id`.
	 * Providing a string replaces the password (`""` clears it).
	 */
	readonly password?: string;
}

export interface DirectNetworkDownloadInput {
	readonly protocol: NetworkSourceProtocol;
	readonly host: string;
	readonly port?: number;
	readonly useTls: boolean;
	readonly remotePath: string;
	readonly username: string;
	readonly password?: string;
}

export interface NetworkRemoteEntry {
	readonly name: string;
	readonly remotePath: string;
	readonly isDir: boolean;
	readonly size?: number;
	readonly modifiedMs?: number;
}

const STREAMING_SCHEMES = new Set([
	"rtsp:",
	"rtsps:",
	"rtmp:",
	"rtmps:",
	"rtmpt:",
	"mms:",
	"mmsh:",
	"rtp:",
	"udp:",
	"ws:",
	"wss:",
]);

const STREAMING_EXTENSIONS = new Set([
	".m3u8",
	".m3u",
	".mpd",
	".pls",
	".asx",
	".xspf",
	".sdp",
]);

const DEFAULT_VIDEO_EXTENSIONS = new Set([
	".mp4",
	".webm",
	".mov",
	".avi",
	".mkv",
	".m4v",
	".mts",
	".m2ts",
	".3gp",
	".osv",
	".insv",
]);

const DEFAULT_AUDIO_EXTENSIONS = new Set([
	".mp3",
	".wav",
	".ogg",
	".aac",
	".flac",
	".m4a",
	".opus",
]);

const DEFAULT_IMAGE_EXTENSIONS = new Set([
	".png",
	".jpg",
	".jpeg",
	".gif",
	".webp",
	".bmp",
	".svg",
	".avif",
	".tif",
	".tiff",
]);

export function inferNetworkFileMediaType(
	nameOrPath: string,
	registryLookup?: (
		fileName: string,
	) => "video" | "image" | "audio" | undefined,
): "video" | "image" | "audio" | null {
	const clean = nameOrPath.split(/[?#]/, 1)[0]?.trim() ?? "";
	if (!clean || isStreamingManifestName(clean)) return null;
	const registered = registryLookup?.(clean);
	if (registered) return registered;
	const dot = clean.lastIndexOf(".");
	if (dot < 0) return null;
	const ext = clean.slice(dot).toLowerCase();
	if (DEFAULT_VIDEO_EXTENSIONS.has(ext)) return "video";
	if (DEFAULT_AUDIO_EXTENSIONS.has(ext)) return "audio";
	if (DEFAULT_IMAGE_EXTENSIONS.has(ext)) return "image";
	return null;
}

export function filterSupportedNetworkEntries(
	entries: readonly NetworkRemoteEntry[],
	registryLookup?: (
		fileName: string,
	) => "video" | "image" | "audio" | undefined,
): NetworkRemoteEntry[] {
	return entries.filter(
		(entry) =>
			entry.isDir ||
			inferNetworkFileMediaType(entry.name, registryLookup) !== null,
	);
}

export function defaultPortForNetworkProtocol(
	protocol: NetworkSourceProtocol,
	useTls: boolean,
): number {
	if (protocol === "ftp") return 21;
	return useTls ? 443 : 80;
}

export function isStreamingManifestName(nameOrPath: string): boolean {
	const clean = nameOrPath.split(/[?#]/, 1)[0]?.trim().toLowerCase() ?? "";
	const dot = clean.lastIndexOf(".");
	if (dot < 0) return false;
	return STREAMING_EXTENSIONS.has(clean.slice(dot));
}

export function normalizeNetworkRemotePath(rawPath: string): string {
	const trimmed = rawPath.trim().replaceAll("\\", "/");
	if (!trimmed || trimmed === "/") return "/";
	const hadTrailingSlash = trimmed.length > 1 && trimmed.endsWith("/");
	const segments: string[] = [];
	for (const part of trimmed.split("/")) {
		if (!part || part === ".") continue;
		if (part === "..") {
			throw new Error("Remote path cannot contain '..' segments");
		}
		segments.push(part);
	}
	if (segments.length === 0) return "/";
	const joined = `/${segments.join("/")}`;
	return hadTrailingSlash ? `${joined}/` : joined;
}

export interface ParsedNetworkUrl {
	protocol: NetworkSourceProtocol;
	host: string;
	port: number;
	useTls: boolean;
	remotePath: string;
	username?: string;
	password?: string;
}

/**
 * Parses a full `ftp://`, `http(s)://`, or `webdav(s)://` (`dav(s)://`) URL
 * into normalized connection fields, rejecting streaming protocols/manifests.
 */
export function parseNetworkSourceUrl(
	rawUrl: string,
	preferredProtocol?: NetworkSourceProtocol,
): ParsedNetworkUrl {
	const trimmed = rawUrl.trim();
	if (!trimmed) {
		throw new Error("Enter a server URL or host");
	}
	const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*:)\/\//.exec(trimmed);
	if (!schemeMatch) {
		throw new Error("URL must include a protocol such as ftp:// or https://");
	}
	const rawScheme = schemeMatch[1].toLowerCase();
	if (STREAMING_SCHEMES.has(rawScheme)) {
		throw new Error(
			`Streaming protocol "${rawScheme.slice(0, -1)}" is not supported; use FTP, HTTP(S), or WebDAV static files`,
		);
	}

	let protocol: NetworkSourceProtocol;
	let useTls = false;
	let normalizedForUrl = trimmed;

	switch (rawScheme) {
		case "ftp:":
			protocol = "ftp";
			useTls = false;
			normalizedForUrl = `http://${trimmed.slice("ftp://".length)}`;
			break;
		case "ftps:":
			throw new Error("FTPS is not supported; use FTP, HTTPS, or WebDAV");
		case "http:":
			protocol = preferredProtocol === "webdav" ? "webdav" : "http";
			useTls = false;
			break;
		case "https:":
			protocol = preferredProtocol === "webdav" ? "webdav" : "http";
			useTls = true;
			break;
		case "webdav:":
		case "dav:":
			protocol = "webdav";
			useTls = false;
			normalizedForUrl = `http://${trimmed.slice(rawScheme.length + 2)}`;
			break;
		case "webdavs:":
		case "davs:":
			protocol = "webdav";
			useTls = true;
			normalizedForUrl = `https://${trimmed.slice(rawScheme.length + 2)}`;
			break;
		default:
			throw new Error(`Unsupported protocol "${rawScheme.slice(0, -1)}"`);
	}

	let parsed: URL;
	try {
		parsed = new URL(normalizedForUrl);
	} catch {
		throw new Error("Invalid network URL");
	}
	if (!parsed.hostname) {
		throw new Error("Network URL is missing a host");
	}
	const decodedPathname = decodeURIComponent(parsed.pathname || "/");
	if (isStreamingManifestName(decodedPathname)) {
		throw new Error(
			"Streaming playlists/manifests (.m3u8, .mpd) are not supported",
		);
	}
	const remotePath = normalizeNetworkRemotePath(decodedPathname);
	const explicitPort = parsed.port ? Number.parseInt(parsed.port, 10) : NaN;
	if (
		parsed.port &&
		(!Number.isInteger(explicitPort) ||
			explicitPort < 1 ||
			explicitPort > 65535)
	) {
		throw new Error("Port must be between 1 and 65535");
	}
	const port = Number.isInteger(explicitPort)
		? explicitPort
		: defaultPortForNetworkProtocol(protocol, useTls);

	return {
		protocol,
		host: parsed.hostname,
		port,
		useTls,
		remotePath,
		...(parsed.username
			? { username: decodeURIComponent(parsed.username) }
			: {}),
		...(parsed.password
			? { password: decodeURIComponent(parsed.password) }
			: {}),
	};
}

export function formatNetworkSourceLabel(input: {
	name?: string;
	protocol: NetworkSourceProtocol;
	host: string;
	port?: number;
	useTls: boolean;
	basePath: string;
}): string {
	const explicit = input.name?.trim();
	if (explicit) return explicit;
	const defaultPort = defaultPortForNetworkProtocol(
		input.protocol,
		input.useTls,
	);
	const portSuffix =
		input.port && input.port !== defaultPort ? `:${input.port}` : "";
	const scheme =
		input.protocol === "ftp"
			? "ftp"
			: input.protocol === "webdav"
				? input.useTls
					? "webdavs"
					: "webdav"
				: input.useTls
					? "https"
					: "http";
	const cleanPath =
		input.basePath && input.basePath !== "/" ? input.basePath : "";
	return `${scheme}://${input.host.trim()}${portSuffix}${cleanPath}`;
}
