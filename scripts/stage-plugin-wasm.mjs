import { cp, mkdir, rm } from "node:fs/promises";
import path from "node:path";
import process from "node:process";

const [buildDirectoryArg, outputName, pluginDirectoryArg] =
	process.argv.slice(2);
if (!buildDirectoryArg || !outputName || !pluginDirectoryArg) {
	throw new Error(
		"Usage: stage-plugin-wasm.mjs <build-directory> <output-name> <plugin-directory>",
	);
}

const buildDirectory = path.resolve(buildDirectoryArg);
const pluginDirectory = path.resolve(pluginDirectoryArg);
const source = path.join(buildDirectory, `${outputName}_bg.wasm`);
const destinationDirectory = path.join(pluginDirectory, "dist");
const destination = path.join(destinationDirectory, `${outputName}_bg.wasm`);

await rm(path.join(pluginDirectory, "dist", "wasm"), {
	recursive: true,
	force: true,
});
await mkdir(destinationDirectory, { recursive: true });
await cp(source, destination);
console.log(`[plugin-wasm] staged ${destination}`);
