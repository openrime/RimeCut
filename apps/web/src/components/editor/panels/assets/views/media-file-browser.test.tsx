import { describe, expect, test } from "bun:test";
import { ChonkyIconName } from "chonky2";
import { renderToStaticMarkup } from "react-dom/server";
import {
	ADD_NETWORK_SOURCE_ICON,
	MediaBrowserIcon,
} from "./media-file-browser";

describe("MediaBrowserIcon", () => {
	test("renders an inward Import icon rather than an outward Upload/Export icon for media import", () => {
		const html = renderToStaticMarkup(
			<MediaBrowserIcon icon={ChonkyIconName.upload} />,
		);
		expect(html).toContain('data-testid="media-import-icon"');
		expect(html).toContain('aria-hidden="true"');
		expect(html).toContain("lucide-import");
		expect(html).toContain("m8 11 4 4 4-4");
		expect(html).not.toContain("lucide-upload");
	});

	test("keeps the Download icon distinct for image clip saving", () => {
		const html = renderToStaticMarkup(
			<MediaBrowserIcon icon={ChonkyIconName.download} />,
		);
		expect(html).toContain("lucide-download");
		expect(html).not.toContain('data-testid="media-import-icon"');
	});

	test("renders the Globe icon for Tauri network source registration", () => {
		const html = renderToStaticMarkup(
			<MediaBrowserIcon icon={ADD_NETWORK_SOURCE_ICON} />,
		);
		expect(html).toContain('data-testid="media-network-add-icon"');
		expect(html).toContain("lucide-globe");
		expect(html).toContain('aria-hidden="true"');
	});
});
