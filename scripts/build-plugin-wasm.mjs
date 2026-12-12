import { rm } from "node:fs/promises";
import path from "node:path";
import { spawn } from "node:child_process";
import process from "node:process";
import { fileURLToPath } from "node:url";

const repositoryRoot = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"..",
);

function readOption(name, required = true) {
	const index = process.argv.indexOf(name);
	const value = index >= 0 ? process.argv[index + 1] : undefined;
	if ((!value || value.startsWith("--")) && required) {
		throw new Error(`${name} requires a value`);
	}
	return value;
}

const crateDirectory = path.resolve(readOption("--crate-dir"));
const outputDirectory = path.resolve(readOption("--out-dir"));
const outputName = readOption("--out-name");
const features = readOption("--features", false);
// One target directory for every plugin wasm crate. They resolve the same
// paths' crates and the same wasm-bindgen graph, so a per-crate
// `rust/*/target` recompiled that graph once per plugin. It sits beside the
// root workspace's `target/` rather than inside it: two graphs sharing a
// wasm32 profile directory let one graph's plain-named artifacts satisfy the
// other's fingerprints.
const cargoTargetDirectory = path.join(repositoryRoot, "target", "wasm-pack");

await rm(outputDirectory, { recursive: true, force: true });
const args = [
	"build",
	crateDirectory,
	"--target",
	"web",
	"--out-dir",
	outputDirectory,
	"--out-name",
	outputName,
];
if (features) args.push("--features", features);

const rustflags = [
	"--cfg=web_sys_unstable_apis",
	"-C",
	"target-feature=+simd128",
].join("\x1f");

await new Promise((resolve, reject) => {
	const child = spawn("wasm-pack", args, {
		stdio: "inherit",
		shell: process.platform === "win32",
		env: {
			...process.env,
			CARGO_ENCODED_RUSTFLAGS: rustflags,
			CARGO_TARGET_DIR: cargoTargetDirectory,
			// Plugin crates are built outside the workspace lock; wasm-pack
			// resolves (and may need to download) their dependency graph, so
			// do not inherit CI's CARGO_NET_OFFLINE from the prefetch helper.
			RUSTC_WRAPPER: "",
			CARGO_BUILD_RUSTC_WRAPPER: "",
			CARGO_NET_OFFLINE: "false",
		},
	});
	child.on("error", reject);
	child.on("exit", (code, signal) => {
		if (code === 0) resolve();
		else reject(new Error(`wasm-pack exited: code=${code} signal=${signal}`));
	});
});
