import type {
	HeadlessSession,
	MediaSourceDescriptor,
	ProjectDocument,
} from "@rimecut/api/headless";
import type { RuntimeEngineLease } from "./runtime-engine";
import { startupTimer } from "@/lib/plugins/startup-timing";
import {
	formatLoadingItemLabel,
	mapWithConcurrency,
	reportProjectLoadingProgress,
} from "@/lib/project/loading-progress";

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
		reportProjectLoadingProgress("Starting playback runtime...");
		lease = await startupTimer.measure("session.create-runtime", createLease);
		if (isCancelled()) return null;
		const engine = lease.engine;
		reportProjectLoadingProgress("Opening project session...");
		session = await startupTimer.measure("session.open", () =>
			engine.openSession({ document }),
		);
		if (isCancelled()) return null;
		const activeSession = session;
		const totalMedia = media.length;
		let startedMedia = 0;
		let openedMedia = 0;
		await mapWithConcurrency(
			media,
			4,
			async (source) => {
				if (isCancelled()) return;
				startedMedia++;
				const rawName =
					typeof source.telemetry?.name === "string"
						? source.telemetry.name
						: undefined;
				const label = formatLoadingItemLabel(rawName, source.mediaId);
				reportProjectLoadingProgress(
					`Opening media: ${label} (${startedMedia}/${totalMedia})`,
				);
				await startupTimer.measure("session.open-media", () =>
					activeSession.openMedia(source),
				);
				openedMedia++;
				if (!isCancelled()) {
					reportProjectLoadingProgress(
						`Opened media: ${label} (${openedMedia}/${totalMedia})`,
					);
				}
			},
			{ isCancelled },
		);
		if (isCancelled()) return null;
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
