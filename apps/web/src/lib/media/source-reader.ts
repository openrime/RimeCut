import type { MediaSource, SourceReader } from "@rimecut/api";
export type { SourceReader } from "@rimecut/api";
import { mediaInputSourceAdapter } from "@/lib/media/input-source";

export function createSourceReader(source: MediaSource | File): SourceReader {
	const mediaSource: MediaSource =
		source instanceof File ? { kind: "file", file: source } : source;

	const reader: SourceReader = {
		getSize: () => mediaInputSourceAdapter.getSize(mediaSource),
		read: (start, end) =>
			mediaInputSourceAdapter.readRange(mediaSource, start, end),
	};
	const readRanges = mediaInputSourceAdapter.readRanges;
	if (
		readRanges &&
		(mediaSource.kind === "native-path" ||
			mediaSource.kind === "app-container-path") &&
		!mediaSource.path.startsWith("http://asset.localhost/")
	) {
		reader.readRanges = (ranges) => readRanges(mediaSource, ranges);
	}
	const prepareTelemetry = mediaInputSourceAdapter.prepareTelemetry;
	if (mediaSource.kind !== "file" && prepareTelemetry) {
		reader.prepareTelemetry = (requiredBrand) =>
			prepareTelemetry(mediaSource, requiredBrand);
	}
	return reader;
}
