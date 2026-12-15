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

test("download progress leads to explicit installation and failures remain retryable", async () => {
	const service = createDesktopUpdater();
	let installed = 0;
	let fail = true;
	service.configure({
		currentVersion: "1.0.0",
		async check() {
			return {
				version: "1.0.1",
				async openRelease() {},
				installer: {
					async download(onProgress) {
						onProgress({ received: 5, total: 10 });
						expect(service.getState()).toMatchObject({
							phase: "downloading",
							progress: { received: 5, total: 10 },
						});
						if (fail) throw Error("checksum mismatch");
					},
					async install() {
						installed++;
					},
				},
			};
		},
	});
	await service.check();
	await service.download();
	expect(service.getState()).toMatchObject({
		phase: "available",
		error: "update_failed",
	});
	expect(installed).toBe(0);
	fail = false;
	await service.download();
	expect(service.getState().phase).toBe("ready");
	expect(installed).toBe(0);
	await service.install();
	expect(installed).toBe(1);
});

test("concurrent clicks share one download and installation failure preserves verified readiness", async () => {
	const service = createDesktopUpdater();
	const gate = Promise.withResolvers<void>();
	let downloads = 0;
	let checks = 0;
	let installs = 0;
	service.configure({
		currentVersion: "1.0.0",
		async check() {
			checks++;
			return {
				version: "1.0.1",
				async openRelease() {
					throw Error("browser failed");
				},
				installer: {
					async download() {
						downloads++;
						await gate.promise;
					},
					async install() {
						installs++;
						if (installs === 1) throw Error("save or handoff failed");
					},
				},
			};
		},
	});
	await service.check();
	await service.install();
	expect(installs).toBe(0);
	const first = service.download();
	expect(service.download()).toBe(first);
	expect(service.check()).toBe(first);
	gate.resolve();
	await first;
	expect(downloads).toBe(1);
	await service.check();
	expect(checks).toBe(1);
	await service.openRelease();
	expect(service.getState().phase).toBe("ready");
	await service.install();
	expect(service.getState()).toMatchObject({
		phase: "ready",
		error: "update_failed",
	});
	await service.install();
	expect(installs).toBe(2);
	expect(service.getState().phase).toBe("installing");
});
