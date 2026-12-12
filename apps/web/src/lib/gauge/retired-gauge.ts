import type { SceneTracks } from "@/lib/timeline";

/** Preserve retired elements on load; never silently drop them from an exported movie. */
export function assertNoRetiredGauge(tracks: SceneTracks): void {
	for (const track of [tracks.main, ...tracks.overlay]) {
		if ("hidden" in track && track.hidden) continue;
		for (const element of track.elements) {
			if ("hidden" in element && element.hidden) continue;
			if (element.type === "gauge" && element.gaugeId === "panorama-globe") {
				throw new Error(
					`The panorama globe instrument “${element.name}” (${element.id}) was retired. Replace it with Motion Attitude, delete it, or hide it before exporting.`,
				);
			}
			if (element.type === "template-clip")
				assertNoRetiredGauge(element.templateScene.tracks);
		}
	}
}
