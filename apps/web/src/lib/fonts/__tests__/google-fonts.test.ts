import { afterAll, beforeEach, expect, test } from "bun:test";
import {
	clearFontAtlasCache,
	loadFontBytes,
	setFontDiagnosticSink,
	type FontSourceDiagnostic,
} from "../google-fonts";

const originalFetch = globalThis.fetch;
let requestedUrls: string[] = [];
let diagnostics: FontSourceDiagnostic[] = [];

function cssFace({
	url,
	range,
	style = "normal",
	weight = "400",
	format = "woff2",
}: {
	url: string;
	range?: string;
	style?: string;
	weight?: string;
	format?: string;
}): string {
	return `@font-face { font-family: "Demo"; font-style: ${style}; font-weight: ${weight}; src: url("${url}") format("${format}");${range ? ` unicode-range: ${range};` : ""} }`;
}

function serveCss(css: string): void {
	globalThis.fetch = (async (input: string | URL | Request) => {
		const url =
			typeof input === "string"
				? input
				: input instanceof URL
					? input.href
					: input.url;
		requestedUrls.push(url);
		if (url.startsWith("https://fonts.googleapis.com/css2")) {
			return new Response(css, { status: 200 });
		}
		return new Response(new Uint8Array([1, 2, 3]), { status: 200 });
	}) as unknown as typeof fetch;
}

beforeEach(() => {
	requestedUrls = [];
	diagnostics = [];
	clearFontAtlasCache();
	setFontDiagnosticSink((diagnostic) => {
		diagnostics.push(diagnostic);
	});
});

afterAll(() => {
	setFontDiagnosticSink(null);
	globalThis.fetch = originalFetch;
});

test("a stalled remote font request falls back rather than blocking rendering and saves", async () => {
	globalThis.fetch = ((_input: string | URL | Request, init?: RequestInit) =>
		new Promise<Response>((_resolve, reject) => {
			init?.signal?.addEventListener(
				"abort",
				() => reject(new Error("aborted")),
				{ once: true },
			);
		})) as typeof fetch;
	const loaded = await loadFontBytes({
		family: "Inter",
		weight: 400,
		style: "normal",
		text: "Saved text",
	});
	expect(loaded.source).toBe("bundled-noto");
	expect(diagnostics.some((d) => d.code === "google-font-unavailable")).toBe(
		true,
	);
}, 5000);

test("selects the local unicode subset that covers the rendered text", async () => {
	const latin = "https://example.test/demo-latin.woff2";
	const cyrillic = "https://example.test/demo-cyrillic.woff2";
	serveCss(
		[
			cssFace({ url: latin, range: "U+0000-00FF" }),
			cssFace({ url: cyrillic, range: "U+0400-045F" }),
		].join("\n"),
	);

	const loaded = await loadFontBytes({
		family: "Demo",
		weight: 400,
		style: "normal",
		text: "Привет",
	});

	expect(loaded.source).toBe("google");
	expect(loaded.subset).toBe(cyrillic);
	expect(loaded.fullFace).toBe(false);
	expect(loaded.resolved).toEqual({
		family: "Demo",
		weight: 400,
		style: "normal",
	});
	expect(diagnostics).toEqual([]);
	expect(requestedUrls).toContain(cyrillic);
	expect(requestedUrls).not.toContain(latin);
});

test("never sends project text or requested weights off-device", async () => {
	serveCss(
		cssFace({
			url: "https://example.test/demo-latin.woff2",
			range: "U+0000-00FF",
		}),
	);

	const loaded = await loadFontBytes({
		family: "Demo",
		weight: 700,
		style: "normal",
		text: "Private caption",
	});

	expect(loaded.weight).toBe(700);
	expect(loaded.resolved.weight).toBe(400);
	for (const url of requestedUrls) {
		expect(url).not.toContain("Private");
		expect(url).not.toContain("caption");
		expect(url).not.toContain("wght");
	}
});

test("falls back with a capability diagnostic when no subset covers the text", async () => {
	const latin = "https://example.test/demo-latin.woff2";
	const cyrillic = "https://example.test/demo-cyrillic.woff2";
	serveCss(
		[
			cssFace({ url: latin, range: "U+0000-00FF" }),
			cssFace({ url: cyrillic, range: "U+0400-045F" }),
		].join("\n"),
	);

	const loaded = await loadFontBytes({
		family: "Demo",
		weight: 400,
		style: "normal",
		text: "AБ",
	});

	expect(loaded.source).toBe("bundled-noto");
	expect(loaded.bytes.byteLength).toBe(0);
	expect(loaded.resolved).toEqual({
		family: "Noto Sans",
		weight: 400,
		style: "normal",
	});
	expect(diagnostics.map((diagnostic) => diagnostic.code)).toEqual([
		"font-subset-coverage",
	]);
	expect(requestedUrls).toEqual([
		"https://fonts.googleapis.com/css2?family=Demo&display=swap",
	]);
});

test("prefers a complete face when the CSS lists one", async () => {
	const subset = "https://example.test/demo-latin.woff2";
	const complete = "https://example.test/demo-complete.ttf";
	serveCss(
		[
			cssFace({ url: subset, range: "U+0000-00FF" }),
			cssFace({ url: complete, format: "truetype" }),
		].join("\n"),
	);

	const loaded = await loadFontBytes({
		family: "Demo",
		weight: 400,
		style: "normal",
		text: "Привет",
	});

	expect(loaded.source).toBe("google");
	expect(loaded.subset).toBe(complete);
	expect(loaded.fullFace).toBe(true);
	expect(diagnostics).toEqual([]);
});

test("requests the italic axis and reports the resolved italic face", async () => {
	serveCss(
		[
			cssFace({
				url: "https://example.test/demo-italic.woff2",
				range: "U+0000-00FF",
				style: "italic",
			}),
			cssFace({
				url: "https://example.test/demo-upright.woff2",
				range: "U+0000-00FF",
			}),
		].join("\n"),
	);

	const italic = await loadFontBytes({
		family: "Demo",
		weight: 700,
		style: "italic",
		text: "Hello",
	});
	expect(italic.subset).toBe("https://example.test/demo-italic.woff2");
	expect(italic.resolved.style).toBe("italic");
	expect(italic.resolved.weight).toBe(400);
	expect(requestedUrls[0]).toBe(
		"https://fonts.googleapis.com/css2?family=Demo:ital@1&display=swap",
	);

	const upright = await loadFontBytes({
		family: "Demo",
		weight: 400,
		style: "normal",
		text: "Hello",
	});
	expect(upright.subset).toBe("https://example.test/demo-upright.woff2");
	expect(upright.resolved.style).toBe("normal");
});
