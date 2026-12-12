import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
	resolveFilmstripCellSlice,
	TimelineFilmstrip,
} from "../timeline-filmstrip";

test("paints the stitched source interval before the Worker supplies a strip", () => {
	const render = (sourceStartSec: number) =>
		renderToStaticMarkup(
			createElement(TimelineFilmstrip, {
				strip: null,
				stitchedCover: { url: "cover", sourceEndSec: 6 },
				sourceStartSec,
				clipDurationSec: 12,
				pixelsPerSecond: 100,
				cellWidthPx: 96,
				retime: { rate: 2 },
			}),
		);
	const untrimmed = render(0);
	expect(untrimmed).toContain('data-testid="timeline-filmstrip-cover"');
	expect(untrimmed).toContain("width:300px");
	expect(render(4)).toContain("width:100px");
	expect(render(6)).not.toContain('data-testid="timeline-filmstrip-cover"');
});

describe("resolveFilmstripCellSlice", () => {
	test("centre-crops a short final tile instead of stretching its left edge", () => {
		const slice = resolveFilmstripCellSlice({
			sourceWidth: 192,
			sourceHeight: 96,
			cellHeight: 96,
			cellLeft: 192,
			cellWidth: 40,
			drawLeft: 192,
			drawRight: 232,
		});
		expect(slice).toEqual({ sourceX: 76, sourceWidth: 40 });
	});

	test("maps a viewport-clipped tile through the same crop", () => {
		const slice = resolveFilmstripCellSlice({
			sourceWidth: 192,
			sourceHeight: 96,
			cellHeight: 96,
			cellLeft: 100,
			cellWidth: 80,
			drawLeft: 120,
			drawRight: 180,
		});
		expect(slice?.sourceX).toBe(76);
		expect(slice?.sourceWidth).toBe(60);
	});
});
