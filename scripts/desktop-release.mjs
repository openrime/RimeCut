import { readFile, writeFile, readdir, mkdir, rename } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const PUBLIC_RELEASE_TARGETS = ["windows-x86_64", "darwin-aarch64"];

export function validateReleaseSigningInputs(environment) {
	const required = ["RIMECUT_UPDATE_PUBLIC_KEY", "TAURI_SIGNING_PRIVATE_KEY"];
	const missing = required.filter((key) => !environment[key]?.trim());
	if (missing.length) {
		throw new Error(
			`Desktop OTA signing is not configured: ${missing.join(", ")}. Set the verification key as an Actions variable and the signing key as an Actions secret; keep this key pair stable across releases.`,
		);
	}
}

export function releaseConfiguration({
	baseVersion,
	builtAt,
	suffix,
	endpoint,
	publicKey,
	allowHttp = false,
}) {
	if (!/^\d+\.\d+\.\d+$/.test(baseVersion))
		throw new Error("expected a base x.y.z version");
	if (!Number.isSafeInteger(builtAt) || builtAt <= 0)
		throw new Error("invalid build timestamp");
	if (
		!/^[0-9A-Za-z-]+$/.test(suffix) ||
		(/^\d+$/.test(suffix) && suffix.startsWith("0"))
	)
		throw new Error("invalid release suffix");
	const url = new URL(endpoint);
	if (
		url.username ||
		url.password ||
		url.search ||
		url.hash ||
		(url.protocol !== "https:" && !(allowHttp && url.protocol === "http:"))
	)
		throw new Error("invalid update endpoint");
	if (!publicKey?.trim()) throw new Error("missing updater public key");
	return {
		version: `${baseVersion}-${suffix}`,
		bundle: { createUpdaterArtifacts: true },
		plugins: {
			updater: {
				pubkey: publicKey.trim(),
				endpoints: [url.href],
				...(allowHttp && { dangerousInsecureTransportProtocol: true }),
			},
		},
	};
}

export function publicVersionSuffix(builtAt) {
	return new Date(builtAt * 1000).toISOString().slice(0, 13).replace("T", "-");
}

export async function updaterManifest({
	directory,
	version,
	builtAt,
	assetBaseUrl,
	expectedTargets,
}) {
	const platforms = {};
	for (const entry of await readdir(directory, {
		recursive: true,
		withFileTypes: true,
	})) {
		if (!entry.isFile() || !entry.name.endsWith(".sig")) continue;
		const file = entry.name.slice(0, -4);
		let target;
		if (file.endsWith("-setup.exe") && file.includes("_x64"))
			target = "windows-x86_64";
		if (file.endsWith(".app.tar.gz")) {
			// Tauri's .app archive has no architecture in its filename. CI
			// preserves the target in its containing artifact directory.
			const parent = file + (entry.parentPath ?? entry.path);
			target = parent.includes("aarch64")
				? "darwin-aarch64"
				: parent.includes("x86_64")
					? "darwin-x86_64"
					: undefined;
		}
		if (!target) throw new Error(`unsupported updater artifact: ${file}`);
		if (platforms[target])
			throw new Error(`duplicate updater target: ${target}`);
		const source = path.join(entry.parentPath ?? entry.path, entry.name);
		const bytes = await readFile(source.slice(0, -4));
		const signature = (await readFile(source, "utf8")).trim();
		if (!bytes.length || !signature)
			throw new Error(`empty updater artifact: ${file}`);
		platforms[target] = {
			url: `${assetBaseUrl.replace(/\/$/, "")}/${encodeURIComponent(file)}`,
			signature,
		};
	}
	if (
		Object.keys(platforms).sort().join() !== [...expectedTargets].sort().join()
	)
		throw new Error("incomplete updater platform matrix");
	return {
		version,
		pub_date: new Date(builtAt * 1000).toISOString(),
		platforms,
	};
}

async function main() {
	if (process.argv[2] === "preflight") {
		validateReleaseSigningInputs(process.env);
		console.log("Desktop OTA signing inputs are configured.");
		return;
	}
	const builtAt = Number(process.env.RIMECUT_UPDATE_BUILT_AT);
	const pkg = JSON.parse(
		await readFile(new URL("../package.json", import.meta.url), "utf8"),
	);
	const suffix = publicVersionSuffix(builtAt);
	const version = `${pkg.version}-${suffix}`;
	if (process.argv[2] === "prepare") {
		validateReleaseSigningInputs(process.env);
		const config = releaseConfiguration({
			baseVersion: pkg.version,
			builtAt,
			suffix,
			endpoint:
				"https://github.com/openrime/rimecut/releases/latest/download/latest.json",
			publicKey: process.env.RIMECUT_UPDATE_PUBLIC_KEY,
		});
		await mkdir(".stage", { recursive: true });
		await writeFile(".stage/desktop-release.json", JSON.stringify(config));
	} else if (process.argv[2] === "manifest") {
		for (const entry of await readdir("artifacts", {
			recursive: true,
			withFileTypes: true,
		})) {
			if (!entry.isFile() || !entry.name.endsWith(".app.tar.gz")) continue;
			const parent = entry.parentPath ?? entry.path;
			const arch = parent.includes("aarch64")
				? "aarch64"
				: parent.includes("x86_64")
					? "x86_64"
					: null;
			if (!arch) throw new Error("missing archive architecture");
			const source = path.join(parent, entry.name);
			const target = path.join(parent, `RimeCut-${arch}.app.tar.gz`);
			await rename(source, target);
			await rename(`${source}.sig`, `${target}.sig`);
		}
		const manifest = await updaterManifest({
			directory: "artifacts",
			version,
			builtAt,
			assetBaseUrl: `https://github.com/openrime/rimecut/releases/download/v${version}`,
			expectedTargets: PUBLIC_RELEASE_TARGETS,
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
