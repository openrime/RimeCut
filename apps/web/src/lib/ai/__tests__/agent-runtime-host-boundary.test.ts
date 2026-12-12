import { describe, expect, test } from "bun:test";
import { hostSnapshotFromDescriptor } from "../agent-runtime";

describe("domain-neutral host snapshot", () => {
	test("binds context and external state to one descriptor", () => {
		const descriptor = {
			projectId: "project-a",
			revision: { counter: 17, hash: "hash-a" },
		};
		expect(hostSnapshotFromDescriptor(descriptor)).toEqual({
			authoritativeContext: {
				text: JSON.stringify(descriptor),
				producedBy: "host",
			},
			externalStateBinding: { scopeId: "project-a", version: "17" },
		});
	});

	test("does not derive an operation id or mutable UI metadata", () => {
		const snapshot = hostSnapshotFromDescriptor({
			projectId: "project-b",
			revision: { counter: 2, hash: "hash-b" },
		});
		expect(snapshot).not.toHaveProperty("operationId");
		expect(snapshot).not.toHaveProperty("undoable");
	});
});
