import { spawn } from "node:child_process";

async function stopProcessTree(child) {
	if (!child.pid) return;
	if (process.platform === "win32") {
		await new Promise((done, reject) => {
			const killer = spawn(
				"taskkill.exe",
				["/PID", String(child.pid), "/T", "/F"],
				{ windowsHide: true, stdio: "ignore" },
			);
			killer.once("error", reject);
			killer.once("exit", () => done());
		});
	} else {
		try {
			process.kill(-child.pid, "SIGKILL");
		} catch (error) {
			if (error.code !== "ESRCH") throw error;
		}
	}
}

export function runMeasurementProcess({
	command,
	args,
	environment,
	timeoutMs = 30 * 60_000,
} = {}) {
	if (!Number.isFinite(timeoutMs) || timeoutMs <= 0)
		return Promise.reject(new Error("measurement timeout must be positive"));
	return new Promise((done, reject) => {
		const child = spawn(command, args, {
			env: environment,
			shell: false,
			detached: process.platform !== "win32",
			stdio: "inherit",
		});
		let timedOut = false;
		let killed = false;
		let exitObserved = false;
		const timeoutError = new Error(
			`performance driver timed out after ${timeoutMs}ms`,
		);
		const timer = setTimeout(() => {
			timedOut = true;
			void stopProcessTree(child)
				.then(() => {
					killed = true;
					if (exitObserved) reject(timeoutError);
				})
				.catch(reject);
		}, timeoutMs);
		child.once("error", (error) => {
			clearTimeout(timer);
			reject(new Error(`performance driver could not start: ${error.message}`));
		});
		child.once("close", (code, signal) => {
			clearTimeout(timer);
			exitObserved = true;
			if (timedOut) {
				if (killed) reject(timeoutError);
				return;
			}
			if (code === 0) done();
			else
				reject(
					new Error(
						`performance driver failed (${signal ? `signal ${signal}` : `exit ${code}`})`,
					),
				);
		});
	});
}
