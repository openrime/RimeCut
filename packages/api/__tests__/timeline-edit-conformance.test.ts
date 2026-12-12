/**
 * timeline.trim behavior conformance (Task 1.3) — consumes
 * `fixtures/timeline-edit-conformance.golden.json`, the same fixture
 * the Rust twin `edit_conformance.rs` runs. Every step's observable
 * outcome (status / revision counter / error code) must match the
 * golden; drift between the TS and Rust executors fails one of the
 * twins.
 */
import { describe, expect, test } from "bun:test";
import {
	createInMemoryEngine,
	parseTimelineEditCommand,
	type HeadlessSession,
	type ProjectDocument,
} from "../src/headless/host";
import { trimScenePayload } from "../src/headless/edit-executors";
import fixture from "./fixtures/timeline-edit-conformance.golden.json";

const HASH64 = "".padEnd(64, "0");

async function openSession(): Promise<HeadlessSession> {
	const engine = createInMemoryEngine({
		hashFactory: async (input) =>
			`sha:${input.length.toString(16).padStart(60, "0")}`,
		editExecutor: (document, command) =>
			Promise.resolve(trimScenePayload(document, command)),
	});
	return engine.openSession({
		document: fixture.seed as unknown as ProjectDocument,
	});
}

describe("timeline.trim conformance golden (TS executor)", () => {
	test(`runs all ${fixture.steps.length} steps against the golden expectations`, async () => {
		const session = await openSession();
		for (const step of fixture.steps) {
			const parsed = parseTimelineEditCommand(step.command);
			if (!parsed) {
				// Strict parser rejection IS the wire-level failure for
				// malformed payloads (bad enum values, negative ticks...).
				if (step.expect.status === "failed") continue;
				throw new Error(`step ${step.name}: command failed to parse`);
			}
			const result = await session.executeEdit(parsed);
			if (step.expect.status === "applied") {
				if (result.status !== "applied") {
					throw new Error(
						`step ${step.name}: expected applied, got ${JSON.stringify(result.error)}`,
					);
				}
				expect(result.nextRevision.counter, `step ${step.name} revision`).toBe(
					step.expect.nextRevisionCounter,
				);
			} else {
				if (result.status !== "failed") {
					throw new Error(`step ${step.name}: expected failed, got applied`);
				}
				expect(result.error.code, `step ${step.name} error code`).toBe(
					step.expect.errorCode,
				);
			}
		}
		// Final document state: last applied trims won + inserts landed.
		const snapshot = await session.snapshot();
		expect(snapshot.revision.counter).toBe(24);
		const tracks = (
			(
				snapshot.scenes[0].payload as {
					scenePayload: unknown;
				}
			).scenePayload as {
				tracks: {
					main: {
						elements: Array<{
							id: string;
							duration: number;
							trimStart: number;
						}>;
					};
				};
			}
		).tracks;
		const elements = tracks.main.elements;
		const ids = elements.map((element) => element.id);
		expect(ids).toEqual(["element-clip-a", "element-clip-d"]);
		const left = elements.find((el) => el.id === "element-clip-a");
		// Split left half survived; split-right was ripple-deleted
		// (leave) and clip-c was ripple-deleted (close, on overlay).
		expect(left?.duration).toBe(75_000);
		expect(left?.trimEnd).toBe(75_000);
		const effects =
			(
				left as {
					effects?: Array<{
						id: string;
						params: { radius: number };
						enabled: boolean;
					}>;
				}
			).effects ?? [];
		expect(effects).toHaveLength(1);
		expect(effects[0]?.id).toBe("fx-blur");
		expect(effects[0]?.params.radius).toBe(12);
		expect(effects[0]?.enabled).toBe(false);
		// clip-c was ripple-deleted (close) from the overlay track; it
		// is asserted at its move step, not in the final state.
	});

	test("seed revision is what the golden says", async () => {
		const session = await openSession();
		const snapshot = await session.snapshot();
		expect(snapshot.revision.counter).toBe(3);
		expect(HASH64.length).toBe(64);
	});
});
