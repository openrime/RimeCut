import { expect, spyOn, test } from "bun:test";
import type { PreparedCanvasFrame } from "./canvas-renderer";
import { compositorHost } from "./compositor/compositor-host";
import { renderProjectCover } from "./project-cover-renderer";

function installDocument(canvas: HTMLCanvasElement) {
	const original = Object.getOwnPropertyDescriptor(globalThis, "document");
	Object.defineProperty(globalThis, "document", {
		configurable: true,
		value: { createElement: () => canvas },
	});
	return () => {
		if (original) Object.defineProperty(globalThis, "document", original);
		else Reflect.deleteProperty(globalThis, "document");
	};
}

const prepared = {
	frame: { width: 1920, height: 1080 },
	textures: [],
} as unknown as PreparedCanvasFrame;

test("renders a project cover through the independent compositor target", async () => {
	const source = { width: 1920, height: 1080 } as CanvasImageSource;
	const drawCalls: unknown[][] = [];
	const canvas = {
		width: 0,
		height: 0,
		getContext: () => ({
			drawImage: (...args: unknown[]) => drawCalls.push(args),
		}),
		toDataURL: (type: string, quality: number) => `${type}:${quality}`,
	} as unknown as HTMLCanvasElement;
	const restoreDocument = installDocument(canvas);
	const independent = spyOn(
		compositorHost,
		"renderIndependent",
	).mockResolvedValue(source);
	try {
		expect(await renderProjectCover({ prepared })).toBe("image/jpeg:0.7");
		expect(drawCalls).toEqual([[source, 0, 0, 480, 270]]);
		expect(independent).toHaveBeenCalledWith(prepared.frame, prepared.textures);
	} finally {
		independent.mockRestore();
		restoreDocument();
	}
});

test("rejects when the independent session fails or is unavailable", async () => {
	const canvas = { width: 0, height: 0 } as HTMLCanvasElement;
	const restoreDocument = installDocument(canvas);
	const independent = spyOn(compositorHost, "renderIndependent");
	try {
		independent.mockRejectedValueOnce(new Error("session failed"));
		await expect(renderProjectCover({ prepared })).rejects.toThrow(
			"session failed",
		);
		independent.mockResolvedValueOnce(null);
		await expect(renderProjectCover({ prepared })).rejects.toThrow(
			"Independent project cover renderer is unavailable",
		);
	} finally {
		independent.mockRestore();
		restoreDocument();
	}
});
