import type {
	HeadlessSession,
	MediaSourceDescriptor,
	ProjectCommandResult,
	ProjectMediaRef,
	ProviderSelection,
	ProviderSet,
	TimelineEditCommand,
	TimelineEditResult,
	SessionDescriptor,
	ProjectRenderSettings,
	ProjectDocument,
	ProjectTransactionPayload,
	ProjectHistoryState,
} from "@rimecut/api/headless";
import { normalizeProviderId } from "@rimecut/api/headless";
import { canonicalJsonStringify } from "@rimecut/api/headless/host";
import type { TScene } from "@/lib/timeline";
import type { FrameRate } from "rimecut-wasm";

export interface HeadlessProjectSettingsProjection {
	readonly projectId: string;
	readonly fps?: FrameRate;
	readonly renderSettings?: ProjectRenderSettings | null;
}

export interface HeadlessCommandReceipt {
	readonly commandId: string;
	readonly before: number;
	readonly after: number;
}

interface CommandCapture {
	readonly records: HeadlessCommandReceipt[];
	readonly scopeId: string;
	nextExpectedRevision: number;
}

interface CaptureState {
	readonly captures: Map<symbol, CommandCapture>;
}

const captures = new WeakMap<HeadlessSession, CaptureState>();
const activeOrigins = new WeakMap<HeadlessSession, symbol>();

function captureOrigin(session: HeadlessSession): symbol | undefined {
	return activeOrigins.get(session);
}

function recordCommit(
	session: HeadlessSession,
	token: symbol | undefined,
	commandId: string,
	before: number,
	nextRevision: number,
): void {
	if (!token) return;
	const capture = captures.get(session)?.captures.get(token);
	if (capture) {
		capture.records.push({ commandId, before, after: nextRevision });
		capture.nextExpectedRevision = nextRevision;
	}
}

export type HeadlessCommandOrigin = <T>(operation: () => T) => T;

function originFailure(
	session: HeadlessSession,
	token: symbol | undefined,
	commandId: string,
): Extract<TimelineEditResult, { status: "failed" }> | undefined {
	if (!token) return;
	const capture = captures.get(session)?.captures.get(token);
	const descriptor = session.describe();
	if (
		!capture ||
		descriptor.projectId !== capture.scopeId ||
		descriptor.revision.counter !== capture.nextExpectedRevision
	)
		return {
			status: "failed",
			commandId,
			error: {
				code: "project-revision-stale",
				message: "Agent command binding no longer matches the host session",
			},
		};
}

/** Capture commits at the serialized command boundary, not via snapshots. */
export async function withHeadlessCommandCapture<T>(
	session: HeadlessSession,
	fn: (origin: HeadlessCommandOrigin) => Promise<T>,
	descriptor: Pick<
		SessionDescriptor,
		"projectId" | "revision"
	> = session.describe(),
): Promise<{
	readonly value: T;
	readonly commits: readonly HeadlessCommandReceipt[];
	readonly ambiguous: boolean;
}> {
	const state = captures.get(session) ?? { captures: new Map() };
	const token = Symbol("agent-command-capture");
	const capture: CommandCapture = {
		records: [],
		scopeId: descriptor.projectId,
		nextExpectedRevision: descriptor.revision.counter,
	};
	state.captures.set(token, capture);
	captures.set(session, state);
	const origin: HeadlessCommandOrigin = (operation) => {
		const previousOrigin = activeOrigins.get(session);
		activeOrigins.set(session, token);
		try {
			return operation();
		} finally {
			if (previousOrigin) activeOrigins.set(session, previousOrigin);
			else activeOrigins.delete(session);
		}
	};
	try {
		const work = fn(origin);
		return {
			value: await work,
			commits: [...capture.records],
			ambiguous: false,
		};
	} finally {
		state.captures.delete(token);
		if (state.captures.size === 0) captures.delete(session);
	}
}

export interface MediaResourceTransition {
	readonly addedIds: readonly string[];
	readonly removedIds: readonly string[];
}
export interface PreparedMediaResourceTransition {
	/** Publication only: all fallible storage/source work belongs in prepare. */
	commit(target: readonly ProjectMediaRef[]): void;
	rollback(): Promise<void>;
}
export interface MediaResourceCoordinator {
	prepare(
		plan: MediaResourceTransition,
	): Promise<PreparedMediaResourceTransition>;
}

export interface HeadlessProjectAdapter {
	/** In-process history binding, unchanged by tool facades; never serialized. */
	readonly historyOwner: symbol;
	executeProjectTransaction(
		payload: ProjectTransactionPayload,
		binding?: { readonly isCurrent: () => boolean },
	): Promise<ProjectCommandResult>;
	getHistoryState(): ProjectHistoryState | undefined;
	registerMediaResources?(coordinator: MediaResourceCoordinator): () => void;
	subscribeProjectMetadata?(
		listener: (projection: {
			projectId: string;
			title?: string;
			updatedAtMs?: number;
			durationMicroseconds?: number;
		}) => void,
	): () => void;
	setProvider(
		capability: string,
		selection: ProviderSelection,
	): Promise<ProjectCommandResult>;
	setProviders(providers: ProviderSet): Promise<ProjectCommandResult>;
	clearProvider(capability: string): Promise<ProjectCommandResult>;
	subscribeProviders(listener: (providers: ProviderSet) => void): () => void;
	subscribeSettings?(
		listener: (settings: HeadlessProjectSettingsProjection) => void,
	): () => void;
	updateSettings(
		settings: Readonly<Record<string, unknown>>,
	): Promise<ProjectCommandResult>;
	upsertScene(scene: TScene): Promise<ProjectCommandResult>;
	importMedia(
		media: ProjectMediaRef,
		settings?: Readonly<Record<string, unknown>>,
	): Promise<ProjectCommandResult>;
	openMedia?(source: MediaSourceDescriptor): Promise<void>;
	updateMediaMetadata?(
		mediaId: string,
		metadata: Readonly<Record<string, unknown>>,
	): Promise<void>;
	closeMedia?(mediaId: string): Promise<void>;
	removeMedia(
		mediaId: string,
		scenes?: readonly TScene[],
	): Promise<ProjectCommandResult>;
	reorderScenes(sceneIds: readonly string[]): Promise<ProjectCommandResult>;
	setCurrentScene(sceneId: string): Promise<ProjectCommandResult>;
	removeScene(sceneId: string): Promise<ProjectCommandResult>;
	/** Task 1.5: dispatch one TimelineEditCommand through the
	 * session's edit executor (serialised with the coarse dispatch
	 * queue — one ordering across both entry points). */
	executeTimelineEdit(
		command: TimelineEditCommand,
		binding?: HeadlessTimelineEditBinding,
	): Promise<TimelineEditResult>;
	/** Current session revision counter (edit-command precondition). */
	describeRevision(): number;
	/** Task 2.2: session-history undo/redo (protocol edit entries). */
	undoTimelineEdit(): Promise<TimelineEditResult>;
	redoTimelineEdit(): Promise<TimelineEditResult>;
	subscribeScenePatches(listener: (patch: ScenePatch) => void): () => void;
}

/** Host-only UI binding evaluated inside the serialized dispatch boundary. */
export interface HeadlessTimelineEditBinding {
	readonly isCurrent: () => boolean;
	readonly prepare?: (
		command: TimelineEditCommand,
		document: ProjectDocument,
	) => TimelineEditCommand;
}

export type ScenePatch =
	| SingleScenePatch
	| { readonly kind: "batch"; readonly patches: readonly SingleScenePatch[] };

type SingleScenePatch =
	| {
			readonly kind: "upsert";
			readonly scene: TScene;
			readonly source?: "timeline-edit";
	  }
	| { readonly kind: "remove"; readonly index: number }
	| {
			readonly kind: "document";
			readonly scenes?: readonly TScene[];
			readonly currentSceneId?: string | null;
	  };

export function createHeadlessProjectAdapter(
	session: HeadlessSession,
): HeadlessProjectAdapter {
	let commandCounter = 0;
	let dispatchQueue = Promise.resolve();
	// Scene publications settle before manager callers inspect canonical results.
	const sceneProjections = new Set<Promise<void>>();
	const settleSceneProjections = () => Promise.all([...sceneProjections]);
	let historyState: ProjectHistoryState | undefined;
	const acknowledged = new Set<string>();
	let mediaResources: MediaResourceCoordinator | undefined;
	const mediaHistory = new Map<
		string,
		{ before: readonly string[]; after: readonly string[] }
	>();
	const mediaPlan = (
		before: readonly string[],
		after: readonly string[],
	): MediaResourceTransition => {
		const oldIds = new Set(before);
		const nextIds = new Set(after);
		return {
			addedIds: after.filter((id) => !oldIds.has(id)),
			removedIds: before.filter((id) => !nextIds.has(id)),
		};
	};
	const prepareMedia = async (
		before: readonly string[],
		after: readonly string[],
	) => {
		const plan = mediaPlan(before, after);
		if (
			!mediaResources ||
			(plan.addedIds.length === 0 && plan.removedIds.length === 0)
		)
			return undefined;
		return mediaResources.prepare(plan);
	};
	const sameMediaIds = (
		before: readonly string[],
		after: readonly string[],
	): boolean => {
		const beforeSet = new Set(before);
		const afterSet = new Set(after);
		return (
			beforeSet.size === afterSet.size &&
			[...beforeSet].every((mediaId) => afterSet.has(mediaId))
		);
	};
	const publishMedia = (
		prepared: PreparedMediaResourceTransition | undefined,
		target: readonly ProjectMediaRef[],
	): void => {
		try {
			prepared?.commit(target);
		} catch (error) {
			console.error(
				"[headless-project-adapter] media resource publication failed",
				error,
			);
		}
	};
	const runMediaHistory = async (
		direction: "undo" | "redo",
	): Promise<TimelineEditResult> => {
		const token =
			direction === "undo" ? historyState?.undoToken : historyState?.redoToken;
		const unit = token ? mediaHistory.get(token) : undefined;
		let prepared: PreparedMediaResourceTransition | undefined;
		if (unit) {
			const current =
				(await session.snapshot()).media?.map((media) => media.mediaId) ?? [];
			prepared = await prepareMedia(
				current,
				direction === "undo" ? unit.before : unit.after,
			);
		}
		let result: TimelineEditResult;
		try {
			result = await (direction === "undo"
				? session.undoEdit()
				: session.redoEdit());
		} catch (error) {
			await prepared?.rollback();
			throw error;
		}
		if (result.status === "applied") {
			await settleSceneProjections();
			rememberHistory(result, false);
			publishMedia(prepared, result.document.media ?? []);
		} else await prepared?.rollback();
		return result;
	};
	const rememberHistory = (
		result: ProjectCommandResult | TimelineEditResult,
		replayable = true,
	) => {
		if (result.status === "failed") return;
		const revision =
			result.status === "applied" ? result.nextRevision : result.revision;
		if (replayable && acknowledged.has(result.commandId)) return;
		if (replayable) acknowledged.add(result.commandId);
		if (
			revision.counter === session.describe().revision.counter &&
			result.history
		)
			historyState = structuredClone(result.history);
	};
	const dispatch = (
		kind:
			| "project.set-provider"
			| "project.set-providers"
			| "project.clear-provider"
			| "project.upsert-scene"
			| "project.commit-timeline"
			| "project.import-media"
			| "project.remove-media"
			| "project.remove-scene"
			| "project.reorder-scenes"
			| "project.set-current-scene"
			| "project.update-settings",
		payload: Record<string, unknown>,
	) => {
		const origin = captureOrigin(session);
		const run = dispatchQueue.then(async () => {
			const descriptor = session.describe();
			commandCounter += 1;
			const commandId = `ui-${descriptor.revision.counter}-${commandCounter}`;
			const failure = originFailure(session, origin, commandId);
			if (failure) return failure;
			const capture = origin
				? captures.get(session)?.captures.get(origin)
				: undefined;
			const command = {
				kind,
				commandId,
				expectedRevision:
					capture?.nextExpectedRevision ?? descriptor.revision.counter,
				payload,
			} as const;
			const result = await session.apply(command);
			await settleSceneProjections();
			rememberHistory(result);
			if (result.status === "applied") {
				recordCommit(
					session,
					origin,
					result.commandId,
					command.expectedRevision,
					result.nextRevision.counter,
				);
			}
			return result;
		});
		dispatchQueue = run.then(
			() => undefined,
			() => undefined,
		);
		return run;
	};
	return {
		historyOwner: Symbol("headless-history"),
		registerMediaResources(coordinator) {
			mediaResources = coordinator;
			return () => {
				if (mediaResources === coordinator) mediaResources = undefined;
			};
		},
		getHistoryState() {
			return historyState && structuredClone(historyState);
		},
		executeProjectTransaction(payload, binding) {
			const requested = structuredClone(payload);
			const origin = captureOrigin(session);
			const run = dispatchQueue.then(
				async (): Promise<ProjectCommandResult> => {
					const descriptor = session.describe();
					const commandId = `ui-project-${descriptor.revision.counter}-${++commandCounter}`;
					if (binding && !binding.isCurrent())
						return {
							status: "failed",
							commandId,
							error: {
								code: "project-revision-stale",
								message: "Project edit Session changed before dispatch",
							},
						};
					const failure = originFailure(session, origin, commandId);
					if (failure) return failure;
					const capture = origin
						? captures.get(session)?.captures.get(origin)
						: undefined;
					const expectedRevision =
						capture?.nextExpectedRevision ?? descriptor.revision.counter;
					const snapshot = await session.snapshot();
					const beforeMedia =
						snapshot.media?.map((media) => media.mediaId) ?? [];
					const targetIds = new Set(beforeMedia);
					for (const operation of requested.operations) {
						if (operation.op === "media.import")
							targetIds.add(operation.media.mediaId);
						if (operation.op === "media.remove")
							for (const id of operation.mediaIds) targetIds.delete(id);
					}
					const prepared = await prepareMedia(beforeMedia, [...targetIds]);
					let result: ProjectCommandResult;
					try {
						if (binding && !binding.isCurrent())
							throw new Error(
								"Media edit Session changed during resource preparation",
							);
						result = await session.apply({
							kind: "project.transaction",
							commandId,
							expectedRevision,
							payload: requested,
						});
					} catch (error) {
						await prepared?.rollback();
						throw error;
					}
					if (result.status === "applied") {
						const afterMedia =
							result.document.media?.map((media) => media.mediaId) ?? [];
						if (result.undoToken && !sameMediaIds(beforeMedia, afterMedia)) {
							mediaHistory.set(result.undoToken, {
								before: beforeMedia,
								after: afterMedia,
							});
						}
						await settleSceneProjections();
						rememberHistory(result);
						recordCommit(
							session,
							origin,
							result.commandId,
							expectedRevision,
							result.nextRevision.counter,
						);
						publishMedia(prepared, result.document.media ?? []);
					} else {
						await prepared?.rollback();
						await settleSceneProjections();
						rememberHistory(result);
					}
					return result;
				},
			);
			dispatchQueue = run.then(
				() => undefined,
				() => undefined,
			);
			return run;
		},
		subscribeProjectMetadata(listener) {
			const subscription = session.subscribe((event) => {
				if (event.type !== "project-patched") return;
				const projection: {
					projectId: string;
					title?: string;
					updatedAtMs?: number;
					durationMicroseconds?: number;
				} = { projectId: session.describe().projectId };
				for (const op of event.patch.ops) {
					if (op.op === "remove") continue;
					if (op.path === "/metadata/title" && typeof op.value === "string")
						projection.title = op.value;
					if (
						op.path === "/metadata/updatedAtMs" &&
						typeof op.value === "number"
					)
						projection.updatedAtMs = op.value;
					if (
						op.path === "/timeline/durationMicroseconds" &&
						typeof op.value === "number"
					)
						projection.durationMicroseconds = op.value;
					if (
						op.path === "/metadata" &&
						op.value &&
						typeof op.value === "object"
					) {
						if ("title" in op.value && typeof op.value.title === "string")
							projection.title = op.value.title;
						if (
							"updatedAtMs" in op.value &&
							typeof op.value.updatedAtMs === "number"
						)
							projection.updatedAtMs = op.value.updatedAtMs;
					}
					if (
						op.path === "/timeline" &&
						op.value &&
						typeof op.value === "object" &&
						"durationMicroseconds" in op.value &&
						typeof op.value.durationMicroseconds === "number"
					)
						projection.durationMicroseconds = op.value.durationMicroseconds;
				}
				if (Object.keys(projection).length > 1) listener(projection);
			});
			return () => subscription.unsubscribe();
		},
		setProvider(capability, selection) {
			return dispatch("project.set-provider", {
				capability,
				providerId: normalizeProviderId(selection.providerId),
				capabilityVersion: selection.capabilityVersion,
				config: selection.config,
			});
		},
		setProviders(providers) {
			return dispatch("project.set-providers", { providers });
		},
		clearProvider(capability) {
			return dispatch("project.clear-provider", { capability });
		},
		subscribeProviders(listener) {
			let active = true;
			let generation = 0;
			const subscription = session.subscribe((event) => {
				if (event.type !== "provider-changed") return;
				// describe() reports the active lease set; project-level pins
				// must come from the authored snapshot so a diagnosed fallback
				// cannot overwrite saved intent in the UI projection.
				const currentGeneration = ++generation;
				void session
					.snapshot()
					.then((document) => {
						if (!active || currentGeneration !== generation) return;
						listener(document.providers);
					})
					.catch((error) => {
						console.error(
							"[headless-adapter] provider snapshot projection failed",
							error,
						);
					});
			});
			return () => {
				active = false;
				subscription.unsubscribe();
			};
		},
		subscribeSettings(listener) {
			let active = true;
			let generation = 0;
			let pendingFps = false;
			let pendingRender = false;
			const scheduleSnapshot = () => {
				if (!active || (!pendingFps && !pendingRender)) return;
				const currentGeneration = ++generation;
				void session
					.snapshot()
					.then((document) => {
						if (!active || currentGeneration !== generation) return;
						const emitFps = pendingFps;
						const emitRender = pendingRender;
						pendingFps = false;
						pendingRender = false;
						listener({
							projectId: document.projectId,
							...(emitFps
								? {
										fps: {
											numerator: document.timeline.frameRateNumerator,
											denominator: document.timeline.frameRateDenominator,
										},
									}
								: {}),
							...(emitRender
								? { renderSettings: document.renderSettings ?? null }
								: {}),
						});
					})
					.catch((error) => {
						if (active)
							console.error(
								"[headless-project-adapter] settings snapshot failed",
								error,
							);
					});
			};
			const subscription = session.subscribe((event) => {
				if (event.type !== "project-patched") return;
				const fpsChanged = event.patch.ops.some(
					(op) =>
						op.path === "/timeline" ||
						op.path === "/timeline/frameRateNumerator" ||
						op.path === "/timeline/frameRateDenominator",
				);
				const renderChanged = event.patch.ops.some(
					(op) =>
						op.path === "/renderSettings" ||
						op.path.startsWith("/renderSettings/"),
				);
				if (!fpsChanged && !renderChanged) return;
				if (fpsChanged) pendingFps = true;
				if (renderChanged) pendingRender = true;
				scheduleSnapshot();
			});
			return () => {
				active = false;
				generation += 1;
				subscription.unsubscribe();
			};
		},
		updateSettings(settings) {
			return dispatch("project.update-settings", { ...settings });
		},

		describeRevision() {
			return session.describe().revision.counter;
		},
		undoTimelineEdit() {
			const origin = captureOrigin(session);
			const run = dispatchQueue.then(async () => {
				const before = session.describe().revision.counter;
				const failure = originFailure(session, origin, "history-undo");
				if (failure) return failure;
				const result = await runMediaHistory("undo");
				await settleSceneProjections();
				rememberHistory(result, false);
				if (result.status === "applied")
					recordCommit(
						session,
						origin,
						result.commandId,
						before,
						result.nextRevision.counter,
					);
				return result;
			});
			dispatchQueue = run.then(
				() => undefined,
				() => undefined,
			);
			return run;
		},
		redoTimelineEdit() {
			const origin = captureOrigin(session);
			const run = dispatchQueue.then(async () => {
				const before = session.describe().revision.counter;
				const failure = originFailure(session, origin, "history-redo");
				if (failure) return failure;
				const result = await runMediaHistory("redo");
				await settleSceneProjections();
				rememberHistory(result, false);
				if (result.status === "applied")
					recordCommit(
						session,
						origin,
						result.commandId,
						before,
						result.nextRevision.counter,
					);
				return result;
			});
			dispatchQueue = run.then(
				() => undefined,
				() => undefined,
			);
			return run;
		},
		/** Task 1.5: one protocol edit command through the session
		 * executor, serialised behind the coarse dispatch queue. */
		executeTimelineEdit(
			command: TimelineEditCommand,
			binding?: HeadlessTimelineEditBinding,
		) {
			const origin = captureOrigin(session);
			const run = dispatchQueue.then(async () => {
				let preparedCommand = command;
				if (binding) {
					const snapshot = await session.snapshot();
					if (
						!binding.isCurrent() ||
						(snapshot.currentSceneId !== undefined &&
							snapshot.currentSceneId !== command.sceneId)
					) {
						return {
							status: "failed",
							commandId: command.commandId,
							error: {
								code: "project-revision-stale",
								message:
									"Parameter edit Session or scene changed before dispatch",
							},
						} as const;
					}
					if (binding.prepare)
						preparedCommand = binding.prepare(command, snapshot);
				}
				const failure = originFailure(session, origin, command.commandId);
				if (failure) return failure;
				const capture = origin
					? captures.get(session)?.captures.get(origin)
					: undefined;
				const boundCommand = capture
					? {
							...preparedCommand,
							expectedRevision: capture.nextExpectedRevision,
						}
					: binding
						? {
								...preparedCommand,
								expectedRevision: session.describe().revision.counter,
							}
						: preparedCommand;
				const result = await session.executeEdit(boundCommand);
				await settleSceneProjections();
				rememberHistory(result);
				if (result.status === "applied")
					recordCommit(
						session,
						origin,
						result.commandId,
						boundCommand.expectedRevision,
						result.nextRevision.counter,
					);
				return result;
			});
			dispatchQueue = run.then(
				() => undefined,
				() => undefined,
			);
			return run;
		},
		upsertScene(scene) {
			const payload = portableScenePayload(scene);
			return dispatch("project.upsert-scene", payload);
		},
		importMedia(media, settings) {
			return dispatch("project.import-media", {
				mediaId: media.mediaId,
				descriptorVersion: media.descriptorVersion,
				metadata: media.metadata,
				...settings,
			});
		},
		async openMedia(source) {
			await session.openMedia(source);
		},
		updateMediaMetadata(mediaId, metadata) {
			return session.updateMediaMetadata(mediaId, metadata);
		},
		closeMedia(mediaId) {
			return session.closeMedia(mediaId);
		},
		removeMedia(mediaId, scenes) {
			return dispatch(
				"project.remove-media",
				scenes
					? {
							mediaId,
							scenes: scenes.map((scene) => portableScenePayload(scene)),
						}
					: { mediaId },
			);
		},
		reorderScenes(sceneIds) {
			return dispatch("project.reorder-scenes", { sceneIds: [...sceneIds] });
		},
		setCurrentScene(sceneId) {
			return dispatch("project.set-current-scene", { sceneId });
		},
		removeScene(sceneId) {
			return dispatch("project.remove-scene", { sceneId });
		},
		subscribeScenePatches(listener) {
			let active = true;
			let generation = 0;
			let navigationPending = false;
			const subscription = session.subscribe((event) => {
				if (
					event.type !== "project-patched" ||
					!event.patch.ops.some(
						(op) =>
							op.path === "/scenes" ||
							op.path.startsWith("/scenes/") ||
							op.path === "/currentSceneId",
					)
				)
					return;
				// A scene-content patch is not a navigation request. Keep explicit
				// navigation across superseded snapshots until it is published.
				navigationPending ||= event.patch.ops.some(
					(op) => op.path === "/currentSceneId",
				);
				const currentGeneration = ++generation;
				// Canonical indices include opaque owners. Project the committed
				// document instead of applying indices to the filtered editor list.
				const pending = session
					.snapshot()
					.then((document) => {
						if (!active || currentGeneration !== generation) return;
						if (document.revision.counter < event.revision.counter) return;
						const scenes = document.scenes
							.filter((entry) => entry.ownerFeatureId === "rimecut.timeline")
							.map((entry) => {
								const payload = entry.payload;
								if (!payload || typeof payload !== "object")
									throw new Error(
										"Invalid canonical scene reference projection",
									);
								const scene =
									"scenePayload" in payload ? payload.scenePayload : payload;
								if (
									!scene ||
									typeof scene !== "object" ||
									!("id" in scene) ||
									!("tracks" in scene)
								)
									throw new Error("Invalid canonical scene payload projection");
								return hydrateSceneDates(scene as TScene);
							});
						const navigation = navigationPending
							? { currentSceneId: document.currentSceneId ?? null }
							: {};
						navigationPending = false;
						listener({ kind: "document", scenes, ...navigation });
					})
					.catch((error) => {
						if (active)
							console.error(
								"[headless-project-adapter] scene snapshot failed",
								error,
							);
					});
				sceneProjections.add(pending);
				void pending.then(() => sceneProjections.delete(pending));
			});
			return () => {
				active = false;
				generation++;
				subscription.unsubscribe();
			};
		},
	};
}

/** Timeline-owned scenes are the editor projection of a portable checkpoint. */
export function projectTimelineScenePayloads(
	document: ProjectDocument,
): TScene[] {
	return document.scenes
		.filter((reference) => reference.ownerFeatureId === "rimecut.timeline")
		.map((reference) => {
			const payload = reference.payload.scenePayload ?? reference.payload;
			if (
				!payload ||
				typeof payload !== "object" ||
				!("tracks" in payload) ||
				!("id" in payload)
			)
				throw new Error(
					`Scene ${reference.sceneId} cannot be projected by this editor`,
				);
			return payload as TScene;
		});
}

export function hydrateSceneDates(scene: TScene): TScene {
	const result = structuredClone(scene);
	const hydrate = (current: TScene): void => {
		if (current.createdAt !== undefined)
			current.createdAt = new Date(current.createdAt);
		if (current.updatedAt !== undefined)
			current.updatedAt = new Date(current.updatedAt);
		for (const group of Object.values(current.tracks ?? {})) {
			for (const track of Array.isArray(group) ? group : [group]) {
				if (
					!track ||
					typeof track !== "object" ||
					!Array.isArray(track.elements)
				)
					continue;
				for (const element of track.elements ?? []) {
					if (element.type === "template-clip" && element.templateScene)
						hydrate(element.templateScene);
				}
			}
		}
	};
	hydrate(result);
	return result;
}

function portableScenePayload(scene: TScene): Record<string, unknown> {
	const source = hasTemplatePoster(scene) ? structuredClone(scene) : scene;
	if (source !== scene) stripTemplatePosters(source);
	assertNoPixelPayload(source);
	const scenePayload = JSON.parse(JSON.stringify(source)) as Record<
		string,
		unknown
	>;
	const payload = {
		sceneId: scene.id,
		ownerFeatureId: "rimecut.timeline",
		payloadSchemaVersion: 1,
		payloadHash: portableHash(scenePayload),
		scenePayload,
	};
	assertNoPixelPayload(payload.scenePayload);
	return payload;
}

function hasTemplatePoster(scene: TScene): boolean {
	const tracks = [scene.tracks?.main, ...(scene.tracks?.overlay ?? [])];
	for (const track of tracks) {
		for (const element of track?.elements ?? []) {
			if (element.type !== "template-clip") continue;
			if (/^data:image\//i.test(element.templateMeta.thumbnail)) return true;
			if (hasTemplatePoster(element.templateScene)) return true;
		}
	}
	return false;
}

function stripTemplatePosters(scene: TScene): void {
	const tracks = [scene.tracks?.main, ...(scene.tracks?.overlay ?? [])];
	for (const track of tracks) {
		for (const element of track?.elements ?? []) {
			if (element.type !== "template-clip") continue;
			if (/^data:image\//i.test(element.templateMeta.thumbnail)) {
				element.templateMeta.thumbnail = "";
			}
			stripTemplatePosters(element.templateScene);
		}
	}
}

function portableHash(scene: unknown): string {
	// Sorted-key canonical JSON input, shared with the Rust SDK's
	// `rimecut_timeline::portable_hash` — same logical scene must stamp
	// the same hash on both hosts regardless of property order.
	let hash = 5381;
	for (const char of canonicalJsonStringify(scene))
		hash = ((hash * 33) ^ char.charCodeAt(0)) >>> 0;
	return hash.toString(16).padStart(64, "0");
}

function assertNoPixelPayload(value: unknown): void {
	if (typeof value === "string" && /^data:(image|video)\//i.test(value)) {
		throw new Error("pixel payload cannot cross HeadlessSession");
	}
	if (!value || typeof value !== "object") return;
	for (const [key, child] of Object.entries(value)) {
		if (/^(pixels|bitmap|rawPixels|pixelData|rgba|rgba8|bytes)$/i.test(key)) {
			throw new Error(`pixel field cannot cross HeadlessSession: ${key}`);
		}
		assertNoPixelPayload(child);
	}
}
