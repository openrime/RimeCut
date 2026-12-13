import { expect, test } from "bun:test";
import { createDesktopUpdater } from "./desktop-updater";

test("startup checks once; release downloads only open after an explicit click", async () => {
	const service = createDesktopUpdater();
	let checks = 0;
	let opened = 0;
	service.configure({
		currentVersion: "0.1.15-abc12345",
		async check() {
			checks++;
			return {
				version: "0.1.15-def12345",
				async openRelease() {
					opened++;
				},
			};
		},
	});
	service.start();
	service.start();
	await service.check();
	expect(checks).toBe(1);
	expect(opened).toBe(0);
	expect(service.getState()).toMatchObject({
		phase: "available",
		version: "0.1.15-def12345",
	});
	service.setAboutOpen(true);
	service.setAboutOpen(false);
	await service.openRelease();
	expect(opened).toBe(1);
	expect(service.getState().phase).toBe("available");
});

test("network failure retains the available release and can be retried", async () => {
	const service = createDesktopUpdater();
	let failure = false;
	service.configure({
		currentVersion: "1.0.0",
		async check() {
			if (failure) throw Error("private endpoint");
			return {
				version: "1.0.1",
				async openRelease() {
					throw Error("browser failed");
				},
			};
		},
	});
	await service.check();
	failure = true;
	await service.check();
	expect(service.getState()).toMatchObject({
		phase: "available",
		version: "1.0.1",
		error: "update_failed",
	});
	await service.openRelease();
	expect(service.getState().error).toBe("update_failed");
});

test("unconfigured Web/development surfaces do not request updates", async () => {
	const service = createDesktopUpdater();
	service.start();
	await service.check();
	await service.openRelease();
	expect(service.getState().phase).toBe("unsupported");
});
