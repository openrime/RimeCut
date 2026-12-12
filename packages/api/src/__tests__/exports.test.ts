import { readFileSync } from "node:fs";
import ts from "typescript";
import { resolve } from "node:path";
import { expect, test } from "bun:test";
import * as api from "../index";
import * as portableHeadless from "../headless";
import * as hostHeadless from "../headless/host";

test("canonical API exports the public plugin contract at version 0.5.0", () => {
	expect(api.PLUGIN_API_VERSION).toBe("0.5.0");
	expect(typeof api.validatePluginManifest).toBe("function");
	expect(typeof api.parseCapabilityId).toBe("function");
	expect(typeof api.CodecBackendRouter).toBe("function");
});

test("portable Headless exports contracts without host lifecycle implementations", () => {
	expect("ProviderCatalog" in portableHeadless).toBe(false);
	expect("ProviderAcquireContext" in portableHeadless).toBe(false);
	expect("ProviderLease" in portableHeadless).toBe(false);
	expect("ProviderSetLease" in portableHeadless).toBe(false);
	expect("trimScenePayload" in portableHeadless).toBe(false);
	expect("EditHistory" in portableHeadless).toBe(false);
	expect("canonicalJsonStringify" in portableHeadless).toBe(false);
	expect("getActiveProviderLease" in portableHeadless).toBe(false);
	expect("createInMemoryEngine" in portableHeadless).toBe(false);
	expect("InProcessReadbackProvider" in portableHeadless).toBe(false);
	expect(typeof hostHeadless.ProviderCatalog).toBe("function");
	expect(typeof hostHeadless.getActiveProviderLease).toBe("function");
	expect(typeof hostHeadless.createInMemoryEngine).toBe("function");
	expect(typeof hostHeadless.InProcessReadbackProvider).toBe("function");
	expect(typeof hostHeadless.trimScenePayload).toBe("function");
	expect(typeof hostHeadless.EditHistory).toBe("function");
	expect(typeof hostHeadless.canonicalJsonStringify).toBe("function");
});

test("ExportJobFactory is available only from the host Headless entry", () => {
	const program = ts.createProgram(
		[
			resolve(import.meta.dir, "../headless/index.ts"),
			resolve(import.meta.dir, "../headless/host/index.ts"),
		],
		{
			skipLibCheck: true,
			target: ts.ScriptTarget.ESNext,
			module: ts.ModuleKind.ESNext,
		},
	);
	const checker = program.getTypeChecker();
	const portable = program.getSourceFile(
		resolve(import.meta.dir, "../headless/index.ts"),
	);
	const host = program.getSourceFile(
		resolve(import.meta.dir, "../headless/host/index.ts"),
	);
	expect(portable).toBeDefined();
	expect(host).toBeDefined();
	if (!portable || !host)
		throw new Error("Headless entrypoints must be in the program");
	const hasExport = (source: ts.SourceFile) =>
		checker
			.getExportsOfModule(checker.getSymbolAtLocation(source)!)
			.some((symbol) => symbol.name === "ExportJobFactory");
	expect(hasExport(portable)).toBe(false);
	expect(hasExport(host)).toBe(true);
});

test("API declaration build tolerates the pinned TypeScript 6 toolchain", () => {
	const config = JSON.parse(
		readFileSync(resolve(import.meta.dir, "../../tsconfig.json"), "utf8"),
	);
	expect(config.compilerOptions.ignoreDeprecations).toBe("6.0");
});
