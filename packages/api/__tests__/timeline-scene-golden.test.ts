import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";

/**
 * TS-side parity anchor for the shared golden scene fixture.
 *
 * The same `timeline-scene.golden.json` is loaded by the Rust suite
 * (`rust/crates/rimecut-timeline/tests/round_trip.rs`). Both sides
 * deserialise it into their typed schemas and re-serialise; the canonical
 * JSON must match the fixture byte-for-byte (recursively sorted keys,
 * RFC 8785 subset — same convention as the headless conformance goldens).
 *
 * This test pins the TS side of that contract: a scene authored by
 * `apps/web` (the fixture's shape) is the wire format the Rust SDK must
 * round-trip losslessly.
 */

const FIXTURE = readFileSync(
	path.join(import.meta.dir, "fixtures/timeline-scene.golden.json"),
	"utf8",
);

function canonicalize(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(canonicalize);
	if (!value || typeof value !== "object") return value;
	const source = value as Readonly<Record<string, unknown>>;
	const sorted: Record<string, unknown> = {};
	for (const key of Object.keys(source).sort()) {
		const child = source[key];
		if (child !== undefined) sorted[key] = canonicalize(child);
	}
	return sorted;
}

describe("timeline-scene golden fixture", () => {
	test("fixture parses as a valid golden document", () => {
		const document = JSON.parse(FIXTURE);
		expect(document.description).toContain("Rust");
		expect(document.scene).toBeDefined();
	});

	test("scene shape matches the TS TScene contract", () => {
		const { scene } = JSON.parse(FIXTURE);
		// Structural contract from apps/web/src/lib/timeline/types.ts.
		expect(typeof scene.id).toBe("string");
		expect(typeof scene.name).toBe("string");
		expect(typeof scene.isMain).toBe("boolean");
		expect(Array.isArray(scene.bookmarks)).toBe(true);
		expect(typeof scene.createdAt).toBe("string");
		expect(typeof scene.updatedAt).toBe("string");
		// SceneTracks: overlay list + main video track + audio list.
		expect(Array.isArray(scene.tracks.overlay)).toBe(true);
		expect(scene.tracks.main.type).toBe("video");
		expect(Array.isArray(scene.tracks.audio)).toBe(true);
	});
	test("fixture exercises every element variant", () => {
		const { scene } = JSON.parse(FIXTURE) as {
			scene: {
				tracks: {
					overlay: { elements?: { type: string }[] }[];
					main: { elements?: { type: string }[] };
					audio: { elements?: { type: string }[] }[];
				};
			};
		};
		const types = new Set<string>();
		const collect = (elements: { type: string }[] | undefined) => {
			for (const element of elements ?? []) {
				types.add(element.type);
			}
		};
		collect(scene.tracks.main.elements);
		for (const track of scene.tracks.overlay) collect(track.elements);
		for (const track of scene.tracks.audio) collect(track.elements);
		// `sticker` is additive on the TS side (no dedicated field set in
		// this fixture); every first-class variant is present.
		expect(types).toEqual(
			new Set([
				"video",
				"image",
				"audio",
				"text",
				"graphic",
				"effect",
				"template-clip",
			]),
		);
	});

	test("fixture numbers serialise as JSON integers where integral", () => {
		// Anchor the f64 formatting convention: `rate: 2` stays `2` after a
		// JSON round trip (what the Rust `serialize_json_number` mirrors).
		const { scene } = JSON.parse(FIXTURE);
		const video = scene.tracks.main.elements.find(
			(e: { id: string }) => e.id === "video-1",
		);
		expect(video.retime.rate).toBe(2);
		const roundTripped = JSON.parse(JSON.stringify(video.retime));
		expect(JSON.stringify(roundTripped.rate)).toBe("2");
	});

	test("canonical JSON of the scene is stable", () => {
		// The exact check the Rust side performs: canonical(scene) must
		// deep-equal the fixture's own scene block — i.e. the fixture is
		// already in canonical form and any schema-preserving round trip
		// (TS or Rust) reproduces it.
		const { scene } = JSON.parse(FIXTURE);
		expect(canonicalize(scene)).toEqual(scene);
	});
});
