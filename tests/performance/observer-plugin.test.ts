import { expect, test } from "bun:test";
import { createPerformanceObserverPlugin } from "./observer-plugin";

test("performance transform instruments only the semantic sampler tick", () => {
	const plugin = createPerformanceObserverPlugin("/observer-runtime.ts");
	const source = [
		"previewSampler.tick();",
		"previewSampler.report(60);",
		"otherSampler.tick();",
	].join("\n");
	const transformed = plugin.transform?.(
		source,
		"/workspace/apps/web/src/components/editor/panels/preview/index.tsx",
	);
	const code =
		typeof transformed === "string" ? transformed : transformed?.code;

	expect(code).toContain('recordPerformanceTick("preview")');
	expect(code).toContain('registerPerformanceMetric("preview")');
	expect(code).toContain("previewSampler.report(60);");
});

test("performance transform does not instrument unrelated application files", () => {
	const plugin = createPerformanceObserverPlugin("/observer-runtime.ts");
	const source = "rafSampler.tick();";

	expect(
		plugin.transform?.(
			source,
			"/workspace/apps/web/src/components/editor/status-bar/fps-readout.tsx",
		),
	).toBeNull();
});
