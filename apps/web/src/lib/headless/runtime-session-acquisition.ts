import type {
	HeadlessSession,
	MediaSourceDescriptor,
	ProjectDocument,
} from "@rimecut/api/headless";
import type { RuntimeEngineLease } from "./runtime-engine";
import { startupTimer } from "@/lib/plugins/startup-timing";

export interface RuntimeSessionAcquisition {
	readonly lease: RuntimeEngineLease;
	readonly session: HeadlessSession;
}

export async function acquireRuntimeSession({
	createLease,
	document,
	media,
	isCancelled,
	publish,
}: {
	createLease(): Promise<RuntimeEngineLease>;
	document: ProjectDocument;
	media: readonly MediaSourceDescriptor[];
	isCancelled(): boolean;
	publish(acquisition: RuntimeSessionAcquisition): void;
}): Promise<RuntimeSessionAcquisition | null> {
	let lease: RuntimeEngineLease | null = null;
	let session: HeadlessSession | null = null;
	try {
		lease = await startupTimer.measure("session.create-runtime", createLease);
		if (isCancelled()) return null;
		const engine = lease.engine;
		session = await startupTimer.measure("session.open", () =>
			engine.openSession({ document }),
		);
		if (isCancelled()) return null;
		for (const source of media) {
			const activeSession = session;
			await startupTimer.measure("session.open-media", () =>
				activeSession.openMedia(source),
			);
			if (isCancelled()) return null;
		}
		const acquisition = { lease, session };
		publish(acquisition);
		lease = null;
		session = null;
		return acquisition;
	} finally {
		try {
			if (session) await session.dispose();
		} finally {
			await lease?.dispose();
		}
	}
}
