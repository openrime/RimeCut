interface DetachablePreviewSession {
	detachSurface(surfaceId: string): Promise<void> | void;
}

export async function detachPreviewSurface(
	session: DetachablePreviewSession,
): Promise<void> {
	try {
		await session.detachSurface("preview");
	} catch (error) {
		if (error instanceof Error && error.message === "session-disposed") return;
		throw error;
	}
}

/** A failed Worker capability belongs to its session, not to a scene or canvas. */
export class WorkerPreviewSurfaceController {
	private readonly unavailableSessions =
		new WeakSet<DetachablePreviewSession>();
	private active: {
		session: DetachablePreviewSession;
		ready: boolean;
		attaching: boolean;
	} | null = null;

	/** Preview owns attachment; decode consumers may use only its ready owner. */
	isReady(session: DetachablePreviewSession): boolean {
		return this.active?.session === session && this.active.ready;
	}

	isAttaching(session: DetachablePreviewSession): boolean {
		return this.active?.session === session && this.active.attaching;
	}

	release(session: DetachablePreviewSession): void {
		if (this.active?.session === session) this.active = null;
	}

	canUse(session: DetachablePreviewSession): boolean {
		return !this.unavailableSessions.has(session);
	}

	async attach({
		session,
		attach,
		isCurrent,
		onReady,
		onFallback,
	}: {
		session: DetachablePreviewSession;
		attach: () => Promise<void>;
		isCurrent: () => boolean;
		onReady: () => void;
		onFallback: (error: unknown) => void;
	}): Promise<void> {
		const owner = { session, ready: false, attaching: true };
		this.active = owner;
		try {
			await attach();
		} catch (error) {
			// Cleanup of an obsolete effect is already queued by its owner. It must
			// never detach or change routing for the replacement surface.
			if (!isCurrent() || this.active !== owner) {
				owner.attaching = false;
				return;
			}
			const message = error instanceof Error ? error.message : String(error);
			if (
				message !== "No WebGPU adapter is available" &&
				!message.startsWith("Failed to request a WebGPU device:") &&
				!message.startsWith("Failed to create a WebGPU surface:") &&
				message !==
					"The output surface does not support the required texture format"
			) {
				owner.attaching = false;
				throw error;
			}
			await detachPreviewSurface(session);
			if (!isCurrent() || this.active !== owner) {
				owner.attaching = false;
				return;
			}
			this.unavailableSessions.add(session);
			owner.attaching = false;
			onFallback(error);
			return;
		}
		if (isCurrent() && this.active === owner) {
			owner.ready = true;
		}
		owner.attaching = false;
		if (isCurrent() && this.active === owner) onReady();
	}
}
