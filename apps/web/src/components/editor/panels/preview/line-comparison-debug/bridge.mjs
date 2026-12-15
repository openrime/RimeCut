const WorkerConstructor = globalThis.Worker;
globalThis.Worker = new Proxy(WorkerConstructor, {
	construct(target, args, newTarget) {
		const worker = Reflect.construct(target, args, newTarget);
		if (String(args[0]).includes("tauri-headless.worker")) {
			globalThis.issue78LinePreviewWorker = worker;
			globalThis.dispatchEvent(new Event("issue78-line-worker"));
		}
		return worker;
	},
});
