/**
 * §14.3.6 cross-runtime conformance — TypeScript side.
 *
 * Loads packages/api/__tests__/fixtures/headless-conformance.golden.json,
 * applies the command sequence through the TypeScript reference
 * `InMemoryHeadlessEngine`, and asserts the resulting state matches
 * the fixture. The identical fixture is consumed by
 * `rust/crates/rimecut-headless/tests/conformance_parity.rs`, so any
 * behavioural drift between the two reference implementations fails
 * both language suites simultaneously.
 *
 * Revision hashes are NOT asserted here: TypeScript `JSON.stringify`
 * writes object keys in insertion order while `serde_json` sorts
 * them alphabetically, so the SHA-256 inputs diverge even though
 * every observable behaviour agrees. Adapters that need byte-for-byte
 * hash parity supply their own `hashFactory`.
 */
import { describe, expect, test } from "bun:test";
import {
	createInMemoryEngine,
	type ProjectCommand,
	type ProjectDocument,
	type SessionEvent,
} from "../src/headless/host";
import fixture from "./fixtures/headless-conformance.golden.json";

interface ExpectedPatch {
	readonly ops: readonly {
		readonly op: string;
		readonly path: string;
	}[];
}

interface Expected {
	readonly statuses: readonly string[];
	readonly revisionCounters: readonly number[];
	readonly patches: readonly ExpectedPatch[];
	readonly finalDocument: {
		readonly schemaVersion: number;
		readonly metadata: unknown;
		readonly providers: Readonly<
			Record<
				string,
				{
					readonly providerId: string;
					readonly capabilityVersion: string;
				}
			>
		>;
		readonly scenes: readonly unknown[];
	};
	readonly providerChangedEvents: readonly {
		readonly capability: string;
		readonly providerId: string;
	}[];
}

const document = fixture.document as ProjectDocument;
const commands = fixture.commands as readonly ProjectCommand[];
const expected = fixture.expected as Expected;

describe("§14.3.6 headless conformance — TypeScript reference vs golden fixture", () => {
	test("applying the fixture command sequence produces the expected patches, statuses and final document", async () => {
		const engine = createInMemoryEngine();
		const session = await engine.openSession({ document });
		const providerChanged: {
			capability: string;
			providerId: string;
		}[] = [];
		session.subscribe((event: SessionEvent) => {
			if (event.type === "provider-changed") {
				providerChanged.push({
					capability: event.capability,
					providerId: event.providerId,
				});
			}
		});

		const statuses: string[] = [];
		const revisionCounters: number[] = [];
		const patches: ExpectedPatch[] = [];
		let lastDocument: ProjectDocument | undefined;
		for (const command of commands) {
			const result = await session.apply(command);
			statuses.push(result.status);
			if (result.status !== "applied") continue;
			revisionCounters.push(result.nextRevision.counter);
			patches.push({
				ops: result.patch.ops.map((op) => ({
					op: op.op,
					path: op.path,
				})),
			});
			lastDocument = result.document;
		}

		expect(statuses).toEqual([...expected.statuses]);
		expect(revisionCounters).toEqual([...expected.revisionCounters]);
		expect(patches).toEqual([...expected.patches]);
		expect(lastDocument).toBeDefined();
		if (!lastDocument) return;
		expect(lastDocument.schemaVersion).toBe(
			expected.finalDocument.schemaVersion,
		);
		expect(lastDocument.metadata).toEqual(
			expected.finalDocument.metadata as never,
		);
		expect(lastDocument.providers).toEqual(
			expected.finalDocument.providers as never,
		);
		expect(lastDocument.scenes).toEqual(expected.finalDocument.scenes as never);
		expect(providerChanged).toEqual([...expected.providerChangedEvents]);
	});
});

import negativeFixture from "./fixtures/headless-conformance-negative.golden.json";

type NegativeOutcome =
	| { readonly status: "applied"; readonly revisionCounter: number }
	| { readonly status: "failed"; readonly code: string };

interface NegativeExpected {
	readonly outcomes: readonly NegativeOutcome[];
	readonly finalRevisionCounter: number;
	readonly finalSchemaVersion: number;
	readonly finalSceneIds: readonly string[];
	readonly finalProviderCapabilities: readonly string[];
}

const negativeDoc = negativeFixture.document as ProjectDocument;
const negativeCommands = negativeFixture.commands as readonly ProjectCommand[];
const negativeExpected = negativeFixture.expected as NegativeExpected;

describe("§14.3.6 headless conformance — negative paths agree with the golden fixture", () => {
	test("mixed applied/failed sequence advances the counter only for applied commands", async () => {
		const engine = createInMemoryEngine();
		const session = await engine.openSession({ document: negativeDoc });
		const outcomes: NegativeOutcome[] = [];
		let latestDocument: ProjectDocument | undefined;
		for (const command of negativeCommands) {
			const result = await session.apply(command);
			if (result.status === "applied") {
				outcomes.push({
					status: "applied",
					revisionCounter: result.nextRevision.counter,
				});
				latestDocument = result.document;
			} else {
				outcomes.push({ status: "failed", code: result.error.code });
			}
		}
		expect(outcomes).toEqual([...negativeExpected.outcomes]);
		const descriptor = session.describe();
		expect(descriptor.revision.counter).toBe(
			negativeExpected.finalRevisionCounter,
		);
		expect(Object.keys(descriptor.providers)).toEqual([
			...negativeExpected.finalProviderCapabilities,
		]);
		expect(latestDocument).toBeDefined();
		if (!latestDocument) return;
		expect(latestDocument.schemaVersion).toBe(
			negativeExpected.finalSchemaVersion,
		);
		expect(latestDocument.scenes.map((s) => s.sceneId)).toEqual([
			...negativeExpected.finalSceneIds,
		]);
	});
});
