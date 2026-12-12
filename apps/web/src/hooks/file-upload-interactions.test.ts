import { expect, test } from "bun:test";
import { createFileUploadInteractions } from "./file-upload-interactions";

function transfer(
	types: string[] = ["Files"],
	files: File[] = [],
): DataTransfer {
	return { types, files } as unknown as DataTransfer;
}

function event(dataTransfer: DataTransfer) {
	return {
		dataTransfer,
		preventDefault() {},
	} as unknown as React.DragEvent;
}

test("file drag interactions ignore editor timeline drags and balance nested enters", () => {
	let active = false;
	let dragOverChanges = 0;
	const dragCounter = { current: 0 };
	const interactions = createFileUploadInteractions({
		isEditorDragActive: () => active,
		setIsDragOver: () => dragOverChanges++,
		dragCounter,
	});

	active = true;
	interactions.handleDragEnter(event(transfer()));
	expect(dragOverChanges).toBe(0);
	active = false;
	interactions.handleDragEnter(event(transfer()));
	interactions.handleDragEnter(event(transfer()));
	expect(dragOverChanges).toBe(2);
	interactions.handleDragLeave(event(transfer()));
	expect(dragOverChanges).toBe(2);
	interactions.handleDragLeave(event(transfer()));
	expect(dragOverChanges).toBe(3);
});

test("drag counter survives recreating interactions between enter and leave", () => {
	const dragCounter = { current: 0 };
	let dragOver = false;
	const create = () =>
		createFileUploadInteractions({
			isEditorDragActive: () => false,
			setIsDragOver: (value) => (dragOver = value),
			dragCounter,
		});

	create().handleDragEnter(event(transfer()));
	create().handleDragLeave(event(transfer()));

	expect(dragOver).toBe(false);
	expect(dragCounter.current).toBe(0);
});

test("drop applies single/multiple selection and emits both file callbacks", () => {
	const file = (name: string) => new File([name], name);
	const first = file("first.mp4");
	const second = file("second.mp4");
	let selected: File[] = [];
	let selectedSources: unknown[] = [];
	const dragOver = { current: null as boolean | null };
	const setDragOver = (value: boolean) => {
		dragOver.current = value;
	};
	const interactions = createFileUploadInteractions({
		isEditorDragActive: () => false,
		setIsDragOver: setDragOver,
		dragCounter: { current: 0 },
		getMultiple: () => false,
		onFilesSelected: (files) => (selected = files),
		onSourcesSelected: (sources) => (selectedSources = sources),
	});
	interactions.handleDrop(event(transfer(["Files"], [first, second])));
	expect(selected).toEqual([first]);
	expect(selectedSources).toEqual([{ kind: "file", file: first }]);
	expect(dragOver.current).toBe(false);

	selected = [];
	selectedSources = [];
	const multi = createFileUploadInteractions({
		isEditorDragActive: () => false,
		setIsDragOver() {},
		dragCounter: { current: 0 },
		getMultiple: () => true,
		onFilesSelected: (files) => (selected = files),
		onSourcesSelected: (sources) => (selectedSources = sources),
	});
	multi.handleDrop(event(transfer(["Files"], [first, second])));
	expect(selected).toEqual([first, second]);
	expect(selectedSources).toEqual([
		{ kind: "file", file: first },
		{ kind: "file", file: second },
	]);
});
