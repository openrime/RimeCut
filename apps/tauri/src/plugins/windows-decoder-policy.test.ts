import { expect, test } from "bun:test";
import { resolveExportBackend } from "../shims/export-backend-policy";

test("Windows native selection without encoder capability exports through WebCodecs", () => {
	// A machine whose encode probe failed still exports through WebCodecs.
	expect(
		resolveExportBackend({
			platform: "windows",
			selected: "native",
			nativeEncodeAvailable: false,
		}),
	).toBe("web");
});
