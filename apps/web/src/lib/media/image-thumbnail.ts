import { renderThumbnailDataUrl } from "./thumbnail";

/** Decodes a temporary Blob URL without registering or persisting a media asset. */
export async function generateImageThumbnailFromBlob({
	blob,
}: {
	blob: Blob;
}): Promise<{ thumbnailUrl: string; width: number; height: number }> {
	const { promise, resolve, reject } = Promise.withResolvers<{
		thumbnailUrl: string;
		width: number;
		height: number;
	}>();
	const image = new window.Image();
	let objectUrl: string | undefined;
	let settled = false;

	const cleanup = () => {
		image.removeEventListener("load", onLoad);
		image.removeEventListener("error", onError);
		if (objectUrl !== undefined) URL.revokeObjectURL(objectUrl);
		image.remove();
	};
	const fail = (error: unknown) => {
		if (settled) return;
		settled = true;
		cleanup();
		reject(
			error instanceof Error ? error : new Error("Could not render image"),
		);
	};
	const onLoad = () => {
		if (settled) return;
		settled = true;
		try {
			const width = image.naturalWidth;
			const height = image.naturalHeight;
			const thumbnailUrl = renderThumbnailDataUrl({
				width,
				height,
				draw: ({ context, width, height }) => {
					context.drawImage(image, 0, 0, width, height);
				},
			});
			resolve({ thumbnailUrl, width, height });
		} catch (error) {
			reject(
				error instanceof Error ? error : new Error("Could not render image"),
			);
		} finally {
			cleanup();
		}
	};
	const onError = () => fail(new Error("Could not load image"));

	try {
		objectUrl = URL.createObjectURL(blob);
		image.addEventListener("load", onLoad);
		image.addEventListener("error", onError);
		image.src = objectUrl;
	} catch (error) {
		fail(error);
	}
	return promise;
}
