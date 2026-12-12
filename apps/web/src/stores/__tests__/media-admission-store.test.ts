import { beforeEach, describe, expect, it } from "bun:test";
import {
	useMediaAdmissionStore,
	type MediaRejectionItem,
} from "../media-admission-store";

describe("MediaAdmissionStore batch lifecycle and ID isolation", () => {
	const item1: MediaRejectionItem = {
		id: "reject-1",
		fileName: "clip1.mov",
		status: "invalid",
	};

	const item2: MediaRejectionItem = {
		id: "reject-2",
		fileName: "clip2.mov",
		status: "transfer-required",
	};

	beforeEach(() => {
		useMediaAdmissionStore.getState().clear();
	});

	it("replaces previous batch and resets per-item maps on new batch", () => {
		const store = useMediaAdmissionStore.getState();

		// Populate batch 1 with UI state
		store.showRejections([item1]);
		store.setBusy({ id: "reject-1", busy: true });
		store.setError({ id: "reject-1", error: "Failed to transcode" });
		store.setDiagnostics({ id: "reject-1", diagnostics: "Packet loss: 12%" });

		expect(useMediaAdmissionStore.getState().rejections).toHaveLength(1);
		expect(useMediaAdmissionStore.getState().busyIds["reject-1"]).toBe(true);

		// Batch 2 arrives: replaces batch 1 and clears maps
		store.showRejections([item2]);

		const stateAfterBatch2 = useMediaAdmissionStore.getState();
		expect(stateAfterBatch2.isOpen).toBe(true);
		expect(stateAfterBatch2.rejections.map((r) => r.id)).toEqual(["reject-2"]);
		expect(stateAfterBatch2.busyIds).toEqual({});
		expect(stateAfterBatch2.errors).toEqual({});
		expect(stateAfterBatch2.diagnostics).toEqual({});
	});

	it("clears all displayed rejections and UI maps on close", () => {
		const store = useMediaAdmissionStore.getState();

		store.showRejections([item1, item2]);
		store.setBusy({ id: "reject-1", busy: true });
		store.setError({ id: "reject-2", error: "Header corrupt" });

		expect(useMediaAdmissionStore.getState().isOpen).toBe(true);

		store.close();

		const closedState = useMediaAdmissionStore.getState();
		expect(closedState.isOpen).toBe(false);
		expect(closedState.rejections).toHaveLength(0);
		expect(closedState.busyIds).toEqual({});
		expect(closedState.errors).toEqual({});
		expect(closedState.diagnostics).toEqual({});
	});

	it("ignores state updates and remove calls for absent IDs", () => {
		const store = useMediaAdmissionStore.getState();

		store.showRejections([item1]);
		expect(useMediaAdmissionStore.getState().rejections).toHaveLength(1);

		// Late updates for absent item2 must have no effect
		store.setBusy({ id: "absent-id", busy: true });
		store.setError({ id: "absent-id", error: "Ghost error" });
		store.setDiagnostics({ id: "absent-id", diagnostics: "Ghost diag" });
		store.removeRejection("absent-id");

		const currentState = useMediaAdmissionStore.getState();
		expect(currentState.rejections.map((r) => r.id)).toEqual(["reject-1"]);
		expect(currentState.busyIds).toEqual({});
		expect(currentState.errors).toEqual({});
		expect(currentState.diagnostics).toEqual({});
		expect(currentState.isOpen).toBe(true);
	});
});
