/** Host operations expose status and cancellation without inventing project receipts. */
export interface HostTask {
	id: string;
	projectId: string;
	sceneId: string;
	kind: string;
	status: "running" | "cancelling" | "succeeded" | "failed" | "cancelled";
	progress: number;
	error?: string;
	result?: unknown;
}
const tasks = new Map<
	string,
	{ task: HostTask; controller: AbortController; cancel?: () => void }
>();

export function startHostTask(
	scope: Pick<HostTask, "projectId" | "sceneId" | "kind">,
	run: (
		signal: AbortSignal,
		progress: (value: number) => void,
	) => Promise<unknown>,
	cancel?: () => void,
): HostTask {
	for (const [id, entry] of tasks)
		if (
			tasks.size >= 64 &&
			!["running", "cancelling"].includes(entry.task.status)
		)
			tasks.delete(id);
	if (tasks.size >= 64) throw new Error("Too many active host tasks.");
	if (
		[...tasks.values()].some(
			({ task }) =>
				task.projectId === scope.projectId &&
				task.kind === scope.kind &&
				["running", "cancelling"].includes(task.status),
		)
	)
		throw new Error(`A ${scope.kind} task is already running.`);
	const task: HostTask = {
		...scope,
		id: crypto.randomUUID(),
		status: "running",
		progress: 0,
	};
	const controller = new AbortController();
	tasks.set(task.id, { task, controller, cancel });
	void Promise.resolve()
		.then(() =>
			run(controller.signal, (value) => {
				task.progress = Math.max(0, Math.min(100, value));
			}),
		)
		.then(
			(result) => {
				if (controller.signal.aborted) task.status = "cancelled";
				else {
					task.status = "succeeded";
					task.progress = 100;
					task.result = result;
				}
			},
			(error) => {
				task.status = controller.signal.aborted ? "cancelled" : "failed";
				task.error = error instanceof Error ? error.message : String(error);
			},
		);
	return { ...task };
}

export function getHostTask(id: string, projectId: string): HostTask {
	const entry = tasks.get(id);
	if (!entry || entry.task.projectId !== projectId)
		throw new Error("Task not found in this project.");
	return { ...entry.task };
}

export function cancelHostTask(id: string, projectId: string): HostTask {
	const task = getHostTask(id, projectId),
		entry = tasks.get(id);
	if (!entry || !["running", "cancelling"].includes(task.status)) return task;
	entry.task.status = "cancelling";
	entry.controller.abort();
	entry.cancel?.();
	return { ...entry.task };
}

export function listHostTasks(projectId: string): HostTask[] {
	return [...tasks.values()]
		.filter(({ task }) => task.projectId === projectId)
		.map(({ task }) => ({ ...task }));
}
