import { describe, expect, test } from "bun:test";
import type { EditorCore } from "@/core";
import { SaveManager } from "../save-manager";

const wait = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

describe("SaveManager.flush", () => {
	test("waits for the in-flight save and a dirty save created while it runs", async () => {
		let resolveFirst!: () => void;
		const firstDone = new Promise<void>((resolve) => {
			resolveFirst = resolve;
		});
		let saves = 0;
		const editor = {
			project: {
				getActiveOrNull: () => ({ metadata: { id: "project" } }),
				getIsLoading: () => false,
				getMigrationState: () => ({ isMigrating: false }),
				saveCurrentProject: async () => {
					saves += 1;
					if (saves === 1) await firstDone;
				},
			},
		} as unknown as EditorCore;
		const manager = new SaveManager(editor, { debounceMs: 1 });
		manager.markDirty();
		await new Promise((resolve) => setTimeout(resolve, 5));
		const flushing = manager.flush();
		await wait();
		expect(saves).toBe(1);
		manager.markDirty();
		resolveFirst();
		await flushing;
		expect(saves).toBe(2);
		expect(manager.getIsDirty()).toBe(false);
		manager.stop();
	});

	test("drains a save dirtied synchronously by save completion", async () => {
		let saves = 0;
		const managerRef: { current: SaveManager | null } = { current: null };
		const editor = {
			project: {
				getActiveOrNull: () => ({ metadata: { id: "project" } }),
				getIsLoading: () => false,
				getMigrationState: () => ({ isMigrating: false }),
				saveCurrentProject: async () => {
					saves += 1;
					if (saves === 1) managerRef.current?.markDirty();
				},
			},
		} as unknown as EditorCore;
		const manager = new SaveManager(editor, { debounceMs: 100 });
		managerRef.current = manager;
		await manager.flush();
		expect(saves).toBe(2);
		expect(manager.getIsDirty()).toBe(false);
	});

	test("clears in-flight state and retains dirty state after a rejected save", async () => {
		let saves = 0;
		const editor = {
			project: {
				getActiveOrNull: () => ({ metadata: { id: "project" } }),
				getIsLoading: () => false,
				getMigrationState: () => ({ isMigrating: false }),
				saveCurrentProject: async () => {
					saves += 1;
					if (saves === 1) throw new Error("failed");
				},
			},
		} as unknown as EditorCore;
		const manager = new SaveManager(editor, { debounceMs: 100 });
		manager.markDirty();
		await expect(manager.flush()).rejects.toThrow("failed");
		expect(manager.getIsDirty()).toBe(true);
		manager.markDirty();
		await manager.flush();
		expect(saves).toBe(2);
	});
});
