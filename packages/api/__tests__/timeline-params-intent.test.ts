import { expect, test } from "bun:test";
import { parseTimelineEditCommand } from "../src/headless";

function paramsCommand() {
	return {
		kind: "timeline.set-params",
		commandId: "params",
		expectedRevision: 0,
		sceneId: "source",
		recordHistory: false,
		payload: {
			payloadVersion: 1,
			elementId: "title",
			sourceTrackId: "text",
			mode: "replace",
			params: { content: "中文文字", opacity: 0.8, stale: null },
		},
	};
}

test("explicit scalar replacement and history policy survive strict wire parsing", () => {
	const input = paramsCommand();
	expect(parseTimelineEditCommand(input)).toEqual(input);
	const legacy = {
		...input,
		recordHistory: undefined,
		payload: {
			payloadVersion: 1,
			elementId: "title",
			params: { opacity: null },
		},
	};
	expect(parseTimelineEditCommand(legacy)).not.toBeNull();
});

test("invalid parameter modes, source guards and history values reject before execution", () => {
	for (const fields of [
		{ mode: null },
		{ mode: "append" },
		{ sourceTrackId: "" },
		{ sourceTrackId: null },
		{ params: { opaque: { nested: true } } },
		{ params: { opacity: Number.NaN } },
	]) {
		const input = paramsCommand();
		expect(
			parseTimelineEditCommand({
				...input,
				payload: { ...input.payload, ...fields },
			}),
		).toBeNull();
	}
	for (const recordHistory of [null, 0, "false", {}])
		expect(
			parseTimelineEditCommand({ ...paramsCommand(), recordHistory }),
		).toBeNull();
});
