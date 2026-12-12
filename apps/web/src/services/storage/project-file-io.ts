/** Host file IO only. Project encoding belongs to the shared Rust/WASM service. */
export interface ProjectFileDestination {
	write(text: string): Promise<void>;
}

type PickerWindow = Window & {
	showSaveFilePicker?: (options: {
		suggestedName: string;
		types: { description: string; accept: Record<string, string[]> }[];
	}) => Promise<FileSystemFileHandle>;
};

export async function pickProjectFileDestination(
	filename: string,
): Promise<ProjectFileDestination | null> {
	const picker = (window as PickerWindow).showSaveFilePicker;
	if (!picker) {
		return {
			async write(text) {
				const url = URL.createObjectURL(
					new Blob([text], { type: "application/json" }),
				);
				const anchor = document.createElement("a");
				anchor.href = url;
				anchor.download = filename;
				anchor.click();
				setTimeout(() => URL.revokeObjectURL(url), 60_000);
			},
		};
	}
	let handle: FileSystemFileHandle;
	try {
		handle = await picker.call(window, {
			suggestedName: filename,
			types: [
				{
					description: "RimeCut Project",
					accept: { "application/json": [".rimp"] },
				},
			],
		});
	} catch (error) {
		if (error instanceof DOMException && error.name === "AbortError")
			return null;
		throw error;
	}
	return {
		async write(text) {
			const writable = await handle.createWritable();
			try {
				await writable.write(text);
				await writable.close();
			} catch (error) {
				await writable.abort().catch(() => undefined);
				throw error;
			}
		},
	};
}

/** Web cannot grant native paths or persisted content URI access. */
export async function authorizeProjectMediaLocator(
	_locators: readonly string[],
): Promise<boolean> {
	return false;
}
