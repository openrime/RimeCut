/**
 * Embedded gauge numeric font (design §4.4): the single font path for
 * both preview and export, so no system-font fallback can diverge
 * between environments. Geist Mono (MIT), served from
 * /gauges/fonts/gauge-numeric.woff2.
 *
 * Registration is environment-neutral: FontFace + the ambient font set
 * (document.fonts on the main thread, self.fonts in workers when
 * available). Loaders must call and await this before rasterizing text
 * layers; failure degrades to the monospace fallback stack without
 * throwing (a missing font must never break a render).
 */

export const GAUGE_FONT_FAMILY = "Geist Mono";

const GAUGE_FONT_URL = "/gauges/fonts/gauge-numeric.woff2";

let fontLoadPromise: Promise<void> | undefined;

interface FontSetLike {
	add(font: unknown): void;
}

function ambientFontSet(): FontSetLike | undefined {
	const scope = globalThis as {
		document?: { fonts?: FontSetLike };
		fonts?: FontSetLike;
	};
	return scope.document?.fonts ?? scope.fonts;
}

/**
 * Register the embedded gauge numeric font in the current environment.
 * Idempotent; resolves when the font is usable (or when the environment
 * cannot register fonts, e.g. bun — drawing then falls back to the
 * CSS monospace stack deterministically).
 */
export function loadGaugeNumericFont(): Promise<void> {
	if (fontLoadPromise) {
		return fontLoadPromise;
	}
	fontLoadPromise = (async () => {
		if (typeof FontFace === "undefined") {
			return;
		}
		const fontSet = ambientFontSet();
		if (!fontSet) {
			return;
		}
		try {
			const font = new FontFace(GAUGE_FONT_FAMILY, `url(${GAUGE_FONT_URL})`);
			await font.load();
			fontSet.add(font);
		} catch (error) {
			console.warn(
				"gauge font registration failed; using monospace fallback",
				error,
			);
		}
	})();
	return fontLoadPromise;
}
