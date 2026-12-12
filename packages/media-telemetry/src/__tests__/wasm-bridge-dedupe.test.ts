import { describe, expect, it } from "bun:test";
import { extractTelemetry } from "../wasm-bridge";

/**
 * Dedupe layer for `extractTelemetry` is a synchronous WeakMap hit before any
 * WASM/worker work starts. Synthetic bytes carry no telemetry, so extraction
 * settles at `null`; what matters here is that every caller on the same
 * `File` receives the *same* in-flight Promise.
 *
 * Guards the invariant that multiple plugin `mediaDetectors` on the same
 * `File` share exactly one parse — a regression here would silently double
 * the WASM cost on every video import.
 */

function fakeFile(name = "sample.mp4", size = 1024, mime = "video/mp4"): File {
	const bytes = new Uint8Array(size);
	return new File([bytes], name, { type: mime });
}

describe("extractTelemetry — WeakMap dedupe", () => {
	it("returns the same Promise reference for concurrent calls on the same File", async () => {
		const file = fakeFile();
		const p1 = extractTelemetry(file);
		const p2 = extractTelemetry(file);
		expect(p1).toBe(p2);
		// Await the shared parse so no rejection escapes the test.
		await expect(p1).resolves.toBeNull();
	});

	it("returns distinct Promises for distinct File instances", async () => {
		// Two Files with identical content are still distinct object
		// identities — the WeakMap keys on identity, matching how the
		// import pipeline holds a single File per pending asset.
		const a = fakeFile("a.mp4");
		const b = fakeFile("b.mp4");
		const pa = extractTelemetry(a);
		const pb = extractTelemetry(b);
		expect(pa).not.toBe(pb);
		await Promise.all([pa, pb]);
	});

	it("caches across at least three back-to-back calls (all mediaDetectors)", async () => {
		// Simulates several mediaDetectors (e.g. `plugin-map-view` + a
		// hypothetical future consumer) racing in `processing.ts`.
		const file = fakeFile();
		const p1 = extractTelemetry(file);
		const p2 = extractTelemetry(file);
		const p3 = extractTelemetry(file);
		expect(p1).toBe(p2);
		expect(p2).toBe(p3);
		await Promise.all([p1, p2, p3]);
	});
});
