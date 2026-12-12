import { afterEach, expect, spyOn, test } from "bun:test";
import { usePreviewStore } from "./preview-store";

let warning: ReturnType<typeof spyOn> | undefined;

afterEach(() => {
	usePreviewStore.getState().setOverlayVisibility({
		overlay: "temporalEmaTelemetry",
		isVisible: false,
	});
	warning?.mockRestore();
	warning = undefined;
});

test("temporal EMA telemetry overlay is opt-in and changes only overlay state", () => {
	warning = spyOn(console, "warn").mockImplementation(() => {});
	usePreviewStore.getState().setOverlayVisibility({
		overlay: "temporalEmaTelemetry",
		isVisible: false,
	});
	const before = usePreviewStore.getState();
	expect(before.overlays.temporalEmaTelemetry).toBe(false);

	before.setOverlayVisibility({
		overlay: "temporalEmaTelemetry",
		isVisible: true,
	});
	const after = usePreviewStore.getState();
	expect(after.overlays.temporalEmaTelemetry).toBe(true);
	expect(after.activeGuide).toBe(before.activeGuide);
	expect(after.gridConfig).toBe(before.gridConfig);
	expect(after.scopePanelVisible).toBe(before.scopePanelVisible);
});
