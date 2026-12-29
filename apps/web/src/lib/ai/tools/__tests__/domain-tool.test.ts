import { expect, test } from "bun:test";
import { domainTool } from "../domain-tool";
import { READ_ANNOTATIONS } from "../annotations";

test("domain tool host undo capability is explicit and defaults off for reads", () => {
	const edit = domainTool(
		"edit_example",
		"Edit",
		{},
		[],
		() => undefined,
		undefined,
		true,
	);
	const read = domainTool(
		"read_example",
		"Read",
		{},
		[],
		() => undefined,
		READ_ANNOTATIONS,
	);
	expect(edit.hostUndoable).toBe(true);
	expect(read.hostUndoable).toBe(false);
});
