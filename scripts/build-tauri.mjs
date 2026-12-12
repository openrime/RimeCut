import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repositoryRoot = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"..",
);
const tauriDirectory = path.join(repositoryRoot, "apps", "tauri");

export function hasTauriFeature(args, feature) {
	const featureArgument = args.find(
		(argument, index) =>
			argument === "--features" && args[index + 1] !== undefined,
	);
	const featureList = featureArgument
		? args[args.indexOf(featureArgument) + 1]
		: args.find((argument) => argument.startsWith("--features="))?.slice(11);
	return (featureList ?? "")
		.split(",")
		.map((value) => value.trim())
		.includes(feature);
}

export function buildTauriEnvironment(args, environment = process.env) {
	return hasTauriFeature(args, "e2e-webdriver")
		? { ...environment, VITE_RIMECUT_E2E_WEBDRIVER: "1" }
		: { ...environment };
}

export function runTauriBuild(args = process.argv.slice(2)) {
	return new Promise((resolve, reject) => {
		const androidTarget = process.env.RIMECUT_ANDROID_TARGET;
		const filteredArgs = args.filter(
			(argument, index) =>
				!argument.startsWith("--bundles") &&
				!(index > 0 && args[index - 1] === "--bundles"),
		);
		const child = androidTarget
			? spawn(
					"bun",
					[
						"x",
						"tauri",
						"android",
						"build",
						"--target",
						androidTarget,
						...filteredArgs,
					],
					{
						cwd: tauriDirectory,
						env: buildTauriEnvironment(args),
						stdio: "inherit",
					},
				)
			: spawn("bun", ["x", "tauri", "build", ...args], {
					cwd: tauriDirectory,
					env: buildTauriEnvironment(args),
					stdio: "inherit",
				});
		child.once("error", reject);
		child.once("exit", (code, signal) => {
			if (signal) {
				reject(new Error(`tauri build terminated by ${signal}`));
			} else if (code === 0) {
				resolve();
			} else {
				reject(new Error(`tauri build exited with code ${code ?? 1}`));
			}
		});
	});
}

if (
	process.argv[1] &&
	path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
	runTauriBuild().catch((error) => {
		console.error(
			`[build-tauri] ${error instanceof Error ? error.message : error}`,
		);
		process.exitCode = 1;
	});
}
