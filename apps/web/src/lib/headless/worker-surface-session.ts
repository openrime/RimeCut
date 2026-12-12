import type { HeadlessSession } from "@rimecut/api/headless";
import type { WorkerSurfaceSession } from "./worker-adapter";

export function isWorkerSurfaceSession(
	session: HeadlessSession,
): session is WorkerSurfaceSession {
	return (
		"attachOffscreenSurface" in session &&
		(session as WorkerSurfaceSession).surfaceKind === "offscreen-canvas"
	);
}
