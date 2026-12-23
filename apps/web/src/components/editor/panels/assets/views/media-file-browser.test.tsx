import { describe, expect, test } from "bun:test";
import { ChonkyIconName } from "chonky2";
import { renderToStaticMarkup } from "react-dom/server";
import {
	ADD_NETWORK_SOURCE_ICON,
	getNetworkFolderIcon,
	MediaBrowserIcon,
	NetworkFilePreviewTile,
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

	test("renders the Server icon rather than Globe for Tauri network source registration", () => {
		const html = renderToStaticMarkup(
			<MediaBrowserIcon icon={ADD_NETWORK_SOURCE_ICON} />,
		);
		expect(html).toContain('data-testid="media-network-add-icon"');
		expect(html).toContain("lucide-server");
		expect(html).not.toContain("lucide-globe");
		expect(html).toContain('aria-hidden="true"');
	});

	test("renders the Server icon rather than Globe for mounted network source roots and remote file badges", () => {
		const RootIcon = getNetworkFolderIcon({ isNetworkRoot: true });
		const rootHtml = renderToStaticMarkup(<RootIcon aria-hidden />);
		expect(rootHtml).toContain("lucide-server");
		expect(rootHtml).not.toContain("lucide-globe");

		const SubfolderIcon = getNetworkFolderIcon({
			isNetworkRoot: false,
			expanded: true,
			hasChildren: true,
		});
		expect(renderToStaticMarkup(<SubfolderIcon aria-hidden />)).toContain(
			"lucide-folder-open",
		);

		const LoadingIcon = getNetworkFolderIcon({
			isNetworkRoot: true,
			networkLoading: true,
		});
		expect(renderToStaticMarkup(<LoadingIcon aria-hidden />)).toContain(
			"lucide-loader-circle",
		);

		const tileHtml = renderToStaticMarkup(
			<NetworkFilePreviewTile name="sample.mp4" />,
		);
		expect(tileHtml).toContain("rimecut-media-network-badge");
		expect(tileHtml).toContain("lucide-server");
		expect(tileHtml).not.toContain("lucide-globe");
	});
});
