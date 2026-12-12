import { expect, test } from "bun:test";
import { createStartupTimer } from "../startup-timing";

test("keeps a common realm clock for overlapping phase correlation", async () => {
	let now = 10;
	const records: unknown[] = [];
	const timer = createStartupTimer(
		(record) => records.push(record),
		() => now,
		1000,
	);
	await timer.measure("outer", async () => {
		now = 12;
		await timer.measure("inner", () => {
			now = 15;
		});
		now = 20;
	});
	expect(records).toEqual([
		{ phase: "inner", startedAtMs: 1012, durationMs: 3, outcome: "ok" },
		{ phase: "outer", startedAtMs: 1010, durationMs: 10, outcome: "ok" },
	]);
});

test("records elapsed phases without retaining operation values", async () => {
	let now = 10;
	const records: unknown[] = [];
	const timer = createStartupTimer(
		(record) => records.push(record),
		() => now,
		0,
	);
	const secret = { path: "private media path" };
	const result = await timer.measure("project.restore", async () => {
		now = 35;
		return secret;
	});
	expect(result).toBe(secret);
	expect(records).toEqual([
		{
			phase: "project.restore",
			startedAtMs: 10,
			durationMs: 25,
			outcome: "ok",
		},
	]);
});

test("records failure without error content and preserves rejection identity", async () => {
	const records: unknown[] = [];
	const timer = createStartupTimer(
		(record) => records.push(record),
		() => 4,
		0,
	);
	const failure = new Error("private path");
	await expect(
		timer.measure(
			"plugins.import",
			async () => {
				throw failure;
			},
			"example.plugin",
		),
	).rejects.toBe(failure);
	expect(records).toEqual([
		{
			phase: "plugins.import",
			startedAtMs: 4,
			pluginId: "example.plugin",
			durationMs: 0,
			outcome: "error",
		},
	]);
});

test("a diagnostic sink failure cannot change a successful startup operation", async () => {
	const timer = createStartupTimer(() => {
		throw new Error("sink failed");
	});
	expect(await timer.measure("project.restore", async () => 42)).toBe(42);
});
