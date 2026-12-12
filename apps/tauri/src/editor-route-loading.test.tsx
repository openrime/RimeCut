import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { EditorRouteLoading } from "./editor-route-loading";

test("editor route shows a visible loading state while its lazy chunk loads", () => {
	const html = renderToStaticMarkup(<EditorRouteLoading />);
	expect(html).toContain("Loading editor...");
	expect(html).toContain("role=\"status\"");
});
