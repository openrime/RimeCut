import { expect, test } from "bun:test";
import { createDesktopUpdater } from "./desktop-updater";

test("checks once, deduplicates actions, and downloads across dialog closure", async () => {
	const service = createDesktopUpdater();
	let checks = 0;
	let downloads = 0;
	let installs = 0;
	let finish: () => void = () => {};
	const pending = new Promise<void>((resolve) => {
		finish = resolve;
	});
	service.configure({
		currentVersion: "0.1.15-abc12345",
		async check() {
			checks++;
			return {
				version: "0.1.15-def12345",
				async download(progress) {
					downloads++;
					progress(12);
					await pending;
					progress(24, 24);
				},
				async install() {
					installs++;
				},
			};
		},
	});
	service.start();
	service.start();
	await service.check();
	await Promise.resolve();
	expect(checks).toBe(1);
	expect(service.getState().phase).toBe("available");
	service.setAboutOpen(true);
	const operation = service.download();
	service.setAboutOpen(false);
	const duplicate = service.download();
	expect(downloads).toBe(1);
	expect(service.getState()).toMatchObject({
		phase: "downloading",
		received: 12,
		total: undefined,
		aboutOpen: false,
	});
	finish();
	await Promise.all([operation, duplicate]);
	expect(service.getState()).toMatchObject({
		phase: "ready",
		received: 24,
		total: 24,
	});
	expect(installs).toBe(0);
	await service.install();
	expect(installs).toBe(1);
});

test("download failure is retryable and installation failure retains verified download", async () => {
	const service = createDesktopUpdater();
	let downloads = 0;
	service.configure({
		currentVersion: "1.0.0",
		async check() {
			return {
				version: "1.0.1",
				async download() {
					if (++downloads === 1) throw Error("private URL");
				},
				async install() {
					throw Error("installer failure");
				},
			};
		},
	});
	await service.check();
	await service.download();
	expect(service.getState()).toMatchObject({
		phase: "error",
		error: "update_failed",
	});
	await service.download();
	await service.install();
	expect(service.getState().phase).toBe("ready");
	expect(downloads).toBe(2);
});

test("unsupported surfaces do not check or install", async () => {
	const service = createDesktopUpdater();
	service.start();
	await service.check();
	await service.install();
	expect(service.getState().phase).toBe("unsupported");
});
