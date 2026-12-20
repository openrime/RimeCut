import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { ProjectLoadingScreen } from "../editor-provider";

describe("ProjectLoadingScreen", () => {
	test("retains Loading project... heading while omitting status element when detail is null", () => {
		const html = renderToStaticMarkup(<ProjectLoadingScreen detail={null} />);
		expect(html).toContain("Loading project...");
		expect(html).not.toContain('data-testid="project-loading-status"');
	});

	test("renders live polite status line with active plugin or media detail", () => {
		const html = renderToStaticMarkup(
			<ProjectLoadingScreen detail="Loading media: VID_2026_001.rimv (3/8)" />,
		);
		expect(html).toContain("Loading project...");
		expect(html).toContain('data-testid="project-loading-status"');
		expect(html).toContain('aria-live="polite"');
		expect(html).toContain("Loading media: VID_2026_001.rimv (3/8)");
	});
});
