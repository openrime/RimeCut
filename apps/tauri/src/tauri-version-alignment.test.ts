import { describe, expect, test } from "bun:test";
import path from "node:path";

function majorMinor(version: string): string {
	const match = /^(\d+)\.(\d+)\./.exec(version);
	if (!match) throw new Error(`invalid semantic version: ${version}`);
	return `${match[1]}.${match[2]}`;
}

describe("Tauri package alignment", () => {
	test("locks the JavaScript API to the Rust framework major/minor", async () => {
		const root = path.resolve(import.meta.dir, "../../..");
		const cargoLock = await Bun.file(path.join(root, "Cargo.lock")).text();
		const appApiEntry = Bun.resolveSync("@tauri-apps/api", import.meta.dir);
		const appApiPackage = (await Bun.file(
			path.join(path.dirname(appApiEntry), "package.json"),
		).json()) as { version: string };
		const rootApiEntry = Bun.resolveSync("@tauri-apps/api", root);
		const rootApiPackage = (await Bun.file(
			path.join(path.dirname(rootApiEntry), "package.json"),
		).json()) as { version: string };
		const rustVersion = /\[\[package\]\]\s+name = "tauri"\s+version = "([^"]+)"/.exec(
			cargoLock,
		)?.[1];

		expect(rustVersion).toBeDefined();
		expect(majorMinor(appApiPackage.version)).toBe(majorMinor(rustVersion!));
		expect(majorMinor(rootApiPackage.version)).toBe(majorMinor(rustVersion!));
	});
});
