import { readFile, writeFile, readdir, mkdir, stat } from "node:fs/promises";
import { createReadStream } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";

export const PUBLIC_RELEASE_TARGETS = ["windows-x86_64", "darwin-aarch64"];

export function releaseConfiguration({
	baseVersion,
	builtAt,
	suffix,
	endpoint,
	releaseBaseUrl,
	downloadBaseUrl,
	allowHttp = false,
}) {
	if (
		!/^\d+\.\d+\.\d+$/.test(baseVersion) ||
		!Number.isSafeInteger(builtAt) ||
		builtAt <= 0 ||
		!/^[0-9A-Za-z-]+$/.test(suffix) ||
		/^0\d+$/.test(suffix) ||
		typeof allowHttp !== "boolean"
	)
		throw new Error("invalid release identity");
	const urls = [endpoint, releaseBaseUrl];
	if (downloadBaseUrl !== undefined) urls.push(downloadBaseUrl);
	for (const value of urls) {
		const url = new URL(value);
		if (
			!["https:", "http:"].includes(url.protocol) ||
			url.username ||
			url.password ||
			url.search ||
			url.hash
		)
			throw new Error("invalid release advisory URL");
	}
	if (downloadBaseUrl !== undefined) {
		const endpointProtocol = new URL(endpoint).protocol;
		const downloadProtocol = new URL(downloadBaseUrl).protocol;
		if (
			(!allowHttp &&
				(endpointProtocol !== "https:" || downloadProtocol !== "https:")) ||
			(endpointProtocol === "https:" && downloadProtocol !== "https:")
		)
			throw new Error("invalid release advisory URL");
	}
	return {
		version: `${baseVersion}-${suffix}`,
		bundle: { createUpdaterArtifacts: false },
		plugins: {
			"release-advisory": {
				endpoint,
				releaseBaseUrl,
				...(downloadBaseUrl ? { downloadBaseUrl } : {}),
				...(allowHttp ? { allowHttp: true } : {}),
			},
		},
	};
}

export function publicVersionSuffix(builtAt) {
	return new Date(builtAt * 1000).toISOString().slice(0, 13).replace("T", "-");
}

export async function releaseManifest({ directory, version, builtAt, tag }) {
	const platforms = [];
	const installers = {};
	for (const entry of await readdir(directory, {
		recursive: true,
		withFileTypes: true,
	})) {
		if (!entry.isFile()) continue;
		const target =
			entry.name.endsWith("-setup.exe") && entry.name.includes("_x64")
				? "windows-x86_64"
				: entry.name.endsWith(".dmg") && entry.name.includes("_aarch64")
					? "darwin-aarch64"
					: null;
		if (!target) throw new Error(`unexpected release artifact: ${entry.name}`);
		if (platforms.includes(target))
			throw new Error("duplicate release platform");
		const installerPath = path.join(entry.parentPath ?? entry.path, entry.name);
		const { size } = await stat(installerPath);
		if (!size) throw new Error("empty installer");
		if (target === "windows-x86_64") {
			if (entry.name !== `RimeCut_${version}_x64-setup.exe`)
				throw new Error("installer version does not match release");
			const hash = createHash("sha256");
			for await (const chunk of createReadStream(installerPath))
				hash.update(chunk);
			installers[target] = {
				file: entry.name,
				size,
				sha256: hash.digest("hex"),
			};
		}
		platforms.push(target);
	}
	if (platforms.length === 0) throw new Error("no release installers found");
	return {
		version,
		pub_date: new Date(builtAt * 1000).toISOString(),
		tag,
		platforms,
		installers,
	};
}

async function main() {
	const builtAt = Number(process.env.RIMECUT_UPDATE_BUILT_AT);
	const pkg = JSON.parse(
		await readFile(new URL("../package.json", import.meta.url), "utf8"),
	);
	const suffix = publicVersionSuffix(builtAt);
	const version = `${pkg.version}-${suffix}`;
	if (process.argv[2] === "prepare") {
		const config = releaseConfiguration({
			baseVersion: pkg.version,
			builtAt,
			suffix,
			endpoint:
				"https://github.com/openrime/rimecut/releases/latest/download/latest.json",
			releaseBaseUrl: "https://github.com/openrime/rimecut/releases/tag",
			downloadBaseUrl: "https://github.com/openrime/rimecut/releases/download",
		});
		await mkdir(".stage", { recursive: true });
		await writeFile(".stage/desktop-release.json", JSON.stringify(config));
	} else if (process.argv[2] === "manifest") {
		const manifest = await releaseManifest({
			directory: "artifacts",
			version,
			builtAt,
			tag: `v${version}`,
		});
		await writeFile("artifacts/latest.json", JSON.stringify(manifest, null, 2));
	} else throw new Error("expected prepare or manifest");
}

if (
	process.argv[1] &&
	path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
)
	main().catch((error) => {
		console.error(error.message);
		process.exitCode = 1;
	});
