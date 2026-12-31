import { NextResponse } from "next/server";

export const SEEDANCE_ALLOWED_HOSTS: readonly string[] = [
	".tos-cn-beijing.volces.com",
	".volces.com",
	".volccdn.com",
];

export const MINIMAX_ALLOWED_HOSTS: readonly string[] = [
	"api.minimax.io",
	".minimax.io",
	"api.minimaxi.com",
	".minimaxi.com",
	"cdn.hailuoai.com",
	"video-product.cdn.minimax.io",
	"filecdn.minimax.chat",
];

export const OPENAI_IMAGE_ALLOWED_HOSTS: readonly string[] = [
	"api.openai.com",
	".openai.azure.com",
	"openrouter.ai",
	"api.together.xyz",
	"api.groq.com",
	"api.siliconflow.cn",
	"dashscope.aliyuncs.com",
	".volces.com",
];

export const AI_CHAT_ALLOWED_HOSTS: readonly string[] = [
	"api.openai.com",
	"api.anthropic.com",
	"api.deepseek.com",
	"generativelanguage.googleapis.com",
	"openrouter.ai",
	"api.groq.com",
	"api.together.xyz",
	"api.mistral.ai",
	"api.x.ai",
	"api.moonshot.cn",
	"api.minimax.io",
	"api.minimaxi.com",
	"dashscope.aliyuncs.com",
	"api.siliconflow.cn",
	"open.bigmodel.cn",
	".volces.com",
	".openai.azure.com",
];

const BLOCKED_HOSTNAMES = new Set([
	"localhost",
	"localhost.localdomain",
	"ip6-localhost",
	"ip6-loopback",
	"metadata.google.internal",
	"metadata.goog",
	"metadata",
	"instance-data",
]);

const BLOCKED_SUFFIXES = [
	".localhost",
	".local",
	".internal",
	".home.arpa",
	".localdomain",
];

function parseIpv4(host: string): [number, number, number, number] | null {
	const parts = host.split(".");
	if (parts.length !== 4) return null;
	const octets: number[] = [];
	for (const part of parts) {
		if (!/^\d{1,3}$/.test(part)) return null;
		const value = Number(part);
		if (!Number.isInteger(value) || value < 0 || value > 255) return null;
		octets.push(value);
	}
	return [octets[0], octets[1], octets[2], octets[3]];
}

export function isPrivateOrReservedIpv4(ip: string): boolean {
	const octets = parseIpv4(ip);
	if (!octets) return false;
	const [a, b, c] = octets;
	if (a === 0) return true; // 0.0.0.0/8
	if (a === 10) return true; // 10.0.0.0/8
	if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
	if (a === 127) return true; // 127.0.0.0/8 loopback
	if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local & cloud metadata
	if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
	if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24
	if (a === 192 && b === 0 && c === 2) return true; // 192.0.2.0/24 TEST-NET-1
	if (a === 192 && b === 168) return true; // 192.168.0.0/16
	if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15
	if (a === 198 && b === 51 && c === 100) return true; // TEST-NET-2
	if (a === 203 && b === 0 && c === 113) return true; // TEST-NET-3
	if (a >= 224) return true; // multicast & reserved (224.0.0.0/4, 240.0.0.0/4)
	return false;
}

function expandIpv6Hextets(raw: string): number[] | null {
	const stripped =
		raw.startsWith("[") && raw.endsWith("]") ? raw.slice(1, -1) : raw;
	const withoutZone = stripped.split("%")[0].toLowerCase();
	if (!withoutZone.includes(":")) return null;

	// Normalize embedded IPv4 tail (e.g. ::ffff:127.0.0.1) into two hextets.
	let normalized = withoutZone;
	const lastColon = normalized.lastIndexOf(":");
	const tail = normalized.slice(lastColon + 1);
	if (tail.includes(".")) {
		const ipv4 = parseIpv4(tail);
		if (!ipv4) return null;
		const hi = ((ipv4[0] << 8) | ipv4[1]).toString(16);
		const lo = ((ipv4[2] << 8) | ipv4[3]).toString(16);
		normalized = `${normalized.slice(0, lastColon + 1)}${hi}:${lo}`;
	}

	const halves = normalized.split("::");
	if (halves.length > 2) return null;
	const left = halves[0] ? halves[0].split(":") : [];
	const right = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
	if (halves.length === 1 && left.length !== 8) return null;
	const missing = 8 - (left.length + right.length);
	if (missing < 0) return null;

	const parts = [...left, ...Array<string>(missing).fill("0"), ...right];
	if (parts.length !== 8) return null;
	const hextets: number[] = [];
	for (const part of parts) {
		if (!/^[0-9a-f]{1,4}$/.test(part)) return null;
		hextets.push(Number.parseInt(part, 16));
	}
	return hextets;
}

export function isPrivateOrReservedIp(rawHost: string): boolean {
	const host = rawHost.trim().toLowerCase();
	if (parseIpv4(host)) {
		return isPrivateOrReservedIpv4(host);
	}
	const hextets = expandIpv6Hextets(host);
	if (!hextets) return false;

	const allZero = hextets.every((h) => h === 0);
	if (allZero) return true; // ::
	if (hextets.slice(0, 7).every((h) => h === 0) && hextets[7] === 1)
		return true; // ::1

	// IPv4-mapped ::ffff:0:0/96 or IPv4-compatible ::0:0/96
	const isV4Mapped =
		hextets[0] === 0 &&
		hextets[1] === 0 &&
		hextets[2] === 0 &&
		hextets[3] === 0 &&
		hextets[4] === 0 &&
		(hextets[5] === 0xffff || hextets[5] === 0);
	if (isV4Mapped) {
		const a = (hextets[6] >> 8) & 0xff;
		const b = hextets[6] & 0xff;
		const c = (hextets[7] >> 8) & 0xff;
		const d = hextets[7] & 0xff;
		return isPrivateOrReservedIpv4(`${a}.${b}.${c}.${d}`);
	}

	// NAT64 well-known prefix 64:ff9b::/96
	if (
		hextets[0] === 0x0064 &&
		hextets[1] === 0xff9b &&
		hextets[2] === 0 &&
		hextets[3] === 0 &&
		hextets[4] === 0 &&
		hextets[5] === 0
	) {
		const a = (hextets[6] >> 8) & 0xff;
		const b = hextets[6] & 0xff;
		const c = (hextets[7] >> 8) & 0xff;
		const d = hextets[7] & 0xff;
		return isPrivateOrReservedIpv4(`${a}.${b}.${c}.${d}`);
	}

	if ((hextets[0] & 0xfe00) === 0xfc00) return true; // fc00::/7 ULA
	if ((hextets[0] & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
	if ((hextets[0] & 0xffc0) === 0xfec0) return true; // fec0::/10 site-local
	if ((hextets[0] & 0xff00) === 0xff00) return true; // ff00::/8 multicast
	if (hextets[0] === 0x2001 && hextets[1] === 0x0db8) return true; // documentation
	return false;
}

function isIpLiteral(hostname: string): boolean {
	const cleaned =
		hostname.startsWith("[") && hostname.endsWith("]")
			? hostname.slice(1, -1)
			: hostname;
	return parseIpv4(cleaned) !== null || expandIpv6Hextets(cleaned) !== null;
}

function parseExtraAllowlistFromEnv(): string[] {
	const raw = process.env.RIMECUT_ALLOWED_UPSTREAM_HOSTS;
	if (!raw) return [];
	return raw
		.split(",")
		.map((entry) => entry.trim().toLowerCase())
		.filter((entry) => entry.length > 0);
}

function matchesHostAllowlist(
	hostname: string,
	allowlist: readonly string[],
): boolean {
	const combined = [...allowlist, ...parseExtraAllowlistFromEnv()];
	return combined.some((entry) => {
		const normalized = entry.toLowerCase();
		if (normalized.startsWith(".")) {
			return hostname === normalized.slice(1) || hostname.endsWith(normalized);
		}
		return hostname === normalized;
	});
}

export type UpstreamUrlValidationResult =
	| { ok: true; url: URL }
	| { ok: false; status: 400 | 403; error: string };

export interface ValidateUpstreamOptions {
	allowlist: readonly string[];
	/**
	 * When true, rejects query strings and fragments so callers concatenating
	 * fixed API path suffixes onto `baseUrl` cannot be smuggled via `?`/`#`.
	 */
	isBaseUrl?: boolean;
	/** Optional DNS resolver override for unit tests. */
	lookupAddresses?: (hostname: string) => Promise<readonly string[]>;
}

async function defaultLookupAddresses(
	hostname: string,
): Promise<readonly string[]> {
	if (process.env.NODE_ENV === "test") {
		// Unit tests mock `fetch` without live network/DNS guarantees (or behind
		// local fake-IP proxies); DNS-rebinding checks are tested deterministically
		// through `options.lookupAddresses`.
		return [];
	}
	try {
		const dns = await import("node:dns/promises");
		const records = await dns.lookup(hostname, { all: true, verbatim: true });
		return records.map((record) => record.address);
	} catch {
		// In edge runtimes without node:dns/promises (e.g. Cloudflare Workers
		// with `global_fetch_strictly_public`), fall back to literal + allowlist
		// enforcement.
		return [];
	}
}

export async function validateUpstreamUrl(
	rawUrl: string,
	options: ValidateUpstreamOptions,
): Promise<UpstreamUrlValidationResult> {
	let parsed: URL;
	try {
		parsed = new URL(rawUrl);
	} catch {
		return { ok: false, status: 400, error: "Invalid upstream URL" };
	}

	if (parsed.protocol !== "https:") {
		return { ok: false, status: 400, error: "Only https URLs are allowed" };
	}
	if (parsed.username || parsed.password) {
		return {
			ok: false,
			status: 400,
			error: "Credentials in upstream URL are not allowed",
		};
	}
	if (parsed.port && parsed.port !== "443") {
		return {
			ok: false,
			status: 403,
			error: "Non-standard upstream ports are not allowed",
		};
	}
	if (options.isBaseUrl && (parsed.search || parsed.hash)) {
		return {
			ok: false,
			status: 400,
			error: "Upstream baseUrl must not contain query or fragment",
		};
	}

	const hostname = parsed.hostname.toLowerCase().replace(/\.+$/, "");
	if (
		!hostname ||
		BLOCKED_HOSTNAMES.has(hostname) ||
		BLOCKED_SUFFIXES.some((suffix) => hostname.endsWith(suffix)) ||
		isIpLiteral(hostname) ||
		isPrivateOrReservedIp(hostname)
	) {
		return { ok: false, status: 403, error: "Upstream host is not allowed" };
	}

	if (!matchesHostAllowlist(hostname, options.allowlist)) {
		return { ok: false, status: 403, error: "Upstream host is not allowed" };
	}

	const lookup = options.lookupAddresses ?? defaultLookupAddresses;
	const resolved = await lookup(hostname);
	for (const address of resolved) {
		if (isPrivateOrReservedIp(address)) {
			return {
				ok: false,
				status: 403,
				error: "Upstream host resolved to a restricted network address",
			};
		}
	}

	return { ok: true, url: parsed };
}

const FALLBACK_WINDOW_MS = 60_000;
const FALLBACK_LIMIT = 100;
const fallbackBuckets = new Map<string, number[]>();

function clientKey(request: Request): string {
	const forwarded = request.headers.get("x-forwarded-for");
	if (forwarded) {
		const first = forwarded.split(",")[0]?.trim();
		if (first) return first;
	}
	return (
		request.headers.get("cf-connecting-ip") ??
		request.headers.get("x-real-ip") ??
		"anonymous"
	);
}

function checkFallbackRateLimit(request: Request): boolean {
	const now = Date.now();
	const key = clientKey(request);
	const cutoff = now - FALLBACK_WINDOW_MS;
	const existing = (fallbackBuckets.get(key) ?? []).filter((ts) => ts > cutoff);
	if (existing.length >= FALLBACK_LIMIT) {
		fallbackBuckets.set(key, existing);
		return true;
	}
	existing.push(now);
	fallbackBuckets.set(key, existing);
	if (fallbackBuckets.size > 4096) {
		for (const [bucketKey, timestamps] of fallbackBuckets) {
			if (timestamps.every((ts) => ts <= cutoff)) {
				fallbackBuckets.delete(bucketKey);
			}
		}
	}
	return false;
}

export function resetFallbackRateLimitForTests(): void {
	fallbackBuckets.clear();
}

function hasRealUpstashConfig(): boolean {
	if (process.env.NODE_ENV === "test") return false;
	const url = process.env.UPSTASH_REDIS_REST_URL?.trim();
	const token = process.env.UPSTASH_REDIS_REST_TOKEN?.trim();
	if (!url || !token || token === "placeholder") return false;
	try {
		const parsed = new URL(url);
		return (
			parsed.hostname !== "placeholder.example.com" &&
			!parsed.hostname.endsWith(".example.com") &&
			!parsed.hostname.endsWith(".invalid")
		);
	} catch {
		return false;
	}
}

export async function enforceProxyGuards(
	request: Request,
): Promise<NextResponse | null> {
	if (hasRealUpstashConfig()) {
		try {
			const { checkRateLimit } = await import("@/lib/rate-limit");
			const { limited } = await checkRateLimit({ request });
			if (limited) {
				return NextResponse.json(
					{ error: "Too many requests" },
					{ status: 429 },
				);
			}
		} catch {
			if (checkFallbackRateLimit(request)) {
				return NextResponse.json(
					{ error: "Too many requests" },
					{ status: 429 },
				);
			}
		}
	} else if (checkFallbackRateLimit(request)) {
		return NextResponse.json({ error: "Too many requests" }, { status: 429 });
	}

	if (process.env.VERCEL || process.env.RIMECUT_ENABLE_BOTID === "1") {
		try {
			const { checkBotId } = await import("botid/server");
			const verification = await checkBotId();
			if (verification.isBot) {
				return NextResponse.json({ error: "Access denied" }, { status: 403 });
			}
		} catch {
			// Skip when running outside a BotID-instrumented deployment.
		}
	}

	return null;
}
