/**
 * `InMemoryHeadlessEngine` / `InMemoryHeadlessSession` — reference
 * implementation of the Phase 2 session state machine
 * (docs/rimecut-refactor.md §14.3.2).
 *
 * The reference implementation is host-independent: no DOM, no
 * Worker, no filesystem, no provider registry. It exists so
 *   1. The Web/WASM Worker adapter (§14.3.3) and the Tauri/Rust
 *      adapter (§14.3.4) can boot against a known-correct state
 *      machine while their own runtime plumbing lands.
 *   2. Conformance tests (§14.3.6) can assert identical command
 *      semantics between the reference impl and every real adapter.
 *   3. Documentation and playgrounds have a working session they
 *      can construct in a few lines.
 *
 * The engine mutates project state through commands only; a
 * revision guard rejects stale writers so multiple parallel UI
 * panels or CLI callers cannot clobber each other (§14.3.2
 * "Revision/precondition"). Long-running calls (`render`,
 * `export`) honour AbortSignal and surface cancellation as
 * `render-cancelled` / `export-cancelled` (§14.3.6 "失败隔离").
 *
 * The reference `render` returns an empty `frames: []`; real
 * adapters plug in provider execution without changing the
 * contract. `export` is a stub that emits a synthetic
 * `ExportProgressUpdate` sequence so downstream UI can be built
 * against the event shape.
 */
import type { RimeCutPlatform } from "../plugin-manifest";
import type {
	ProviderCatalog,
	ProviderLease,
	ProviderSetLease,
} from "./host/provider-catalog";
import {
	bindActiveProviderLeases,
	unbindActiveProviderLeases,
} from "./host/provider-catalog";
import type {
	CapabilityDescriptor,
	ExportJob,
	ExportJobFactory,
	ExportJobRequest,
	ExportProgressUpdate,
	ExportResult,
	HeadlessEngine,
	HeadlessSession,
	RenderSurfaceDescriptor,
	SelectProviderRequest,
	SessionDescriptor,
	SessionEvent,
	SessionLifecycleState,
	SessionOpenOptions,
	SessionRenderRequest,
	SessionRenderResult,
	SessionSubscription,
} from "./session";
import type {
	ProjectCommand,
	ProjectCommandKind,
	ProjectCommandResult,
	ProjectPatch,
} from "./project-command";
import type {
	ProjectDocument,
	ProjectRevision,
	ProjectSceneRef,
	ProviderSelection,
	ProviderSet,
} from "./project-document";
import type {
	EngineError,
	EngineErrorCode,
	EngineErrorDetail,
} from "./engine-error";
import { canonicalJsonStringify } from "./canonical-json";
import {
	normalizeProviderDocument,
	normalizeProviderId,
	normalizeProviderSelections,
} from "../provider-identity";
import { HEADLESS_API_VERSION } from "./versions";
import type { MediaHandle, MediaSourceDescriptor } from "./portable-media";
import type {
	TimelineEditCommand,
	TimelineEditResult,
} from "./timeline-command";
import { EditHistory, type EditHistoryEntry } from "./edit-history";
import type {
	TimelineEditExecutorFn,
	TimelineProjectSettings,
} from "./edit-executors";
import type {
	DocumentDelta,
	DocumentValuePresence,
	ProjectHistoryState,
	ProjectTransactionExecutor,
	ProjectTransactionOutcome,
} from "./project-transaction";
import { parseProjectTransactionPayload } from "./project-transaction";
import type { DocumentHistoryEntry } from "./edit-history";

interface CommandContext {
	readonly session: InMemoryHeadlessSession;
	readonly command: ProjectCommand;
	document: ProjectDocument;
}

type CommandHandler = (
	ctx: CommandContext,
) => Promise<{ document: ProjectDocument; patch: ProjectPatch }>;

const COMMAND_HANDLERS: Readonly<
	Partial<Record<ProjectCommandKind, CommandHandler>>
> = {
	"project.open": handleOpen,
	"project.close": handleClose,
	"project.import-media": handleImportMedia,
	"project.remove-media": handleRemoveMedia,
	"project.set-provider": handleSetProvider,
	"project.set-providers": handleSetProviders,
	"project.clear-provider": handleClearProvider,
	"project.upsert-scene": handleUpsertScene,
	"project.commit-timeline": handleCommitTimeline,
	"project.remove-scene": handleRemoveScene,
	"project.reorder-scenes": handleReorderScenes,
	"project.set-current-scene": handleSetCurrentScene,
	"project.update-metadata": handleUpdateMetadata,
	"project.update-settings": handleUpdateSettings,
	"project.migrate-schema": handleMigrateSchema,
};

export interface InMemoryEngineOptions {
	readonly idFactory?: () => string;
	readonly hashFactory?: (input: string) => Promise<string>;
	readonly capabilities?: readonly CapabilityDescriptor[];
	readonly providerCatalog?: ProviderCatalog;
	readonly platform?: RimeCutPlatform;
	readonly publicFallback?: Readonly<Record<string, string | undefined>>;
	/** Task 1.2: host-injected timeline edit executor. Without it
	 * `executeEdit` keeps the `edit-command-unsupported` default. */
	readonly editExecutor?: TimelineEditExecutorFn;
	/** Host IO factory; Rust remains the sole export scheduler. */
	readonly exportJobFactory?: ExportJobFactory;
	/** Host-injected renderer hook used to model an in-flight frame. */
	readonly renderExecutor?: (request: SessionRenderRequest) => Promise<void>;
	/** Host-injected native/WASM transaction executor. */
	readonly projectTransactionExecutor?: ProjectTransactionExecutor;
	/** Native/WASM-only business-rule replay for document history. */
	readonly projectTransactionHistoryExecutor?: (
		document: ProjectDocument,
		delta: DocumentDelta,
		direction: "undo" | "redo",
	) => Promise<ProjectTransactionOutcome>;
}

export function createInMemoryEngine(
	options: InMemoryEngineOptions = {},
): HeadlessEngine {
	return new InMemoryHeadlessEngine(options);
}

const MAX_REVISION_COUNTER = 9_007_199_254_740_991;

class InMemoryHeadlessEngine implements HeadlessEngine {
	readonly apiVersion = HEADLESS_API_VERSION;
	private readonly sessions = new Map<string, InMemoryHeadlessSession>();
	private readonly options: Required<
		Pick<InMemoryEngineOptions, "idFactory" | "hashFactory">
	>;
	private readonly capabilities: readonly CapabilityDescriptor[];
	private readonly providerCatalog: ProviderCatalog | null;
	private readonly publicFallback: Readonly<Record<string, string | undefined>>;
	private readonly exportJobFactory: ExportJobFactory | null;
	private readonly renderExecutor:
		| ((request: SessionRenderRequest) => Promise<void>)
		| null;
	private readonly platform: RimeCutPlatform;
	private readonly editExecutor: TimelineEditExecutorFn | null;
	private readonly projectTransactionExecutor: ProjectTransactionExecutor | null;
	private readonly projectTransactionHistoryExecutor:
		| InMemoryEngineOptions["projectTransactionHistoryExecutor"]
		| null;
	private counter = 0;

	constructor(options: InMemoryEngineOptions) {
		this.options = {
			idFactory: options.idFactory ?? (() => `inmem-${++this.counter}`),
			hashFactory: options.hashFactory ?? sha256Hex,
		};
		this.capabilities =
			options.capabilities ?? options.providerCatalog?.listCapabilities() ?? [];
		this.providerCatalog = options.providerCatalog ?? null;
		this.publicFallback = options.publicFallback ?? {};
		this.platform = options.platform ?? "web";
		// No default executor: production engines inject the canonical Rust
		// executor (see worker-host-engine / tauri providers). The TS
		// `edit-executors` module is the reference oracle that tests and
		// hosts may wire explicitly; injecting it here would silently make
		// the TS implementation the production authority.
		this.editExecutor = options.editExecutor ?? null;
		this.projectTransactionExecutor =
			options.projectTransactionExecutor ?? null;
		this.projectTransactionHistoryExecutor =
			options.projectTransactionHistoryExecutor ?? null;
		this.exportJobFactory = options.exportJobFactory ?? null;
		this.renderExecutor = options.renderExecutor ?? null;
	}
	async openSession(options: SessionOpenOptions): Promise<HeadlessSession> {
		// Persisted documents and user preferences may carry historic provider
		// identities. Normalize before resolution so the registry is only ever
		// asked for canonical ids; revisions, config and unknown capabilities
		// are untouched.
		const document = normalizeProviderDocument(options.document);
		const userProviders = normalizeProviderSelections<ProviderSet>(
			options.userProviders ?? {},
		);
		const revision: unknown = document.revision;
		if (
			!isSettingsObject(revision) ||
			Object.keys(revision).some(
				(key) => key !== "counter" && key !== "hash",
			) ||
			typeof revision.counter !== "number" ||
			!Number.isSafeInteger(revision.counter) ||
			revision.counter < 0 ||
			typeof revision.hash !== "string"
		) {
			throw makeError(
				"session-invalid",
				"project revision requires only a nonnegative safe integer counter and a string hash",
				{ projectId: document.projectId },
			);
		}
		const sessionId = this.options.idFactory();
		const requestedProviders = { ...document.providers };
		for (const [capability, selection] of Object.entries(userProviders)) {
			if (!(capability in requestedProviders)) {
				requestedProviders[capability] = selection;
			}
		}
		const advertisedCapabilities = new Set(
			this.capabilities.map(({ capability }) => capability),
		);
		const hasExplicitSelection = Object.keys(requestedProviders).length > 0;
		const catalogCapabilities = hasExplicitSelection
			? Object.keys(requestedProviders).filter((capability) =>
					advertisedCapabilities.has(capability),
				)
			: Object.keys(this.publicFallback).filter(
					(capability) => this.publicFallback[capability] !== undefined,
				);
		let preferred: Record<string, string> | undefined;
		if (hasExplicitSelection && catalogCapabilities.length > 0) {
			preferred = {};
			for (const capability of catalogCapabilities) {
				const selection = requestedProviders[capability];
				if (selection) preferred[capability] = selection.providerId;
			}
		}
		const providerSetLease =
			this.providerCatalog && catalogCapabilities.length > 0
				? await this.providerCatalog.acquire({
						sessionId,
						platform: this.platform,
						capabilities: catalogCapabilities,
						preferred,
						publicFallback: this.publicFallback,
					})
				: null;
		const session = new InMemoryHeadlessSession(
			sessionId,
			document,
			userProviders,
			this.options.hashFactory,
			providerSetLease,
			this.providerCatalog,
			this.platform,
			this.editExecutor,
			this.projectTransactionExecutor,
			this.projectTransactionHistoryExecutor,
			this.exportJobFactory,
			this.renderExecutor,
			(id) => this.sessions.delete(id),
		);
		this.sessions.set(sessionId, session);
		try {
			await session.initialize(options.signal);
			return session;
		} catch (error) {
			this.sessions.delete(sessionId);
			throw error;
		}
	}

	listSessions(): readonly SessionDescriptor[] {
		return Array.from(this.sessions.values(), (session) => session.describe());
	}

	listCapabilities(): readonly CapabilityDescriptor[] {
		return this.capabilities.map((entry) => ({
			capability: entry.capability,
			providers: [...entry.providers],
		}));
	}
}

/**
 * In-memory session. Owns the document, emits lifecycle events,
 * serialises command application through a queue so no two commands
 * mutate the document at once, and drains providers before running a
 * `project.set-provider` swap.
 */
class InMemoryHeadlessSession implements HeadlessSession {
	private state: SessionLifecycleState = "created";
	private document: ProjectDocument;
	private readonly userProviders: ProviderSet;
	private readonly listeners = new Set<(event: SessionEvent) => void>();
	private readonly media = new Map<string, MediaSourceDescriptor>();
	private readonly frames = new Set<string>();
	private readonly surfaces = new Map<string, RenderSurfaceDescriptor>();
	private commandChain: Promise<void> = Promise.resolve();
	private disposal: Promise<void> | null = null;
	/**
	 * Applied-command results by `commandId` (Task 0.3 idempotency):
	 * replaying an applied id returns the cached result without
	 * dispatching or bumping revision; the same id with a different
	 * canonical payload rejects. Bounded LRU so long sessions cannot
	 * grow unbounded.
	 */
	private readonly appliedCommands = new Map<
		string,
		{ payloadKey: string; result: ProjectCommandResult }
	>();
	private static readonly APPLIED_COMMAND_LIMIT = 1024;
	private readonly providerLeases: Map<string, ProviderLease>;
	/**
	 * Lease identities produced by a startup whole-set fallback, captured after
	 * activation. A fallback diagnosis for such a capability stays until an
	 * explicit successful `set-provider` supersedes it, even when the document
	 * authored no pin (zero-plugin baseline).
	 */
	private startupFallbackLeases: ReadonlyMap<string, string> | null = null;
	/** Capabilities whose resolution was explicitly superseded after startup. */
	private readonly explicitProviderSelections = new Set<string>();
	/** Live export jobs; disposed only after cancel + terminal result. */
	private readonly exportJobs = new Map<string, ExportJob>();
	/**
	 * Job ids reserved before the host factory runs. Guards reentrant and
	 * same-turn duplicate exports; released on factory failure so a failed
	 * construction can be retried with the same id.
	 */
	private readonly pendingExportJobs = new Set<string>();
	private providerTransitioning = false;
	private readonly editExecutor: TimelineEditExecutorFn | null;
	/** Task 1.2: applied EDIT results by commandId (same replay /
	 * conflict / bound semantics as appliedCommands). */
	private readonly appliedEditCommands = new Map<
		string,
		{ payloadKey: string; result: TimelineEditResult }
	>();
	/** Task 2.1: authoritative edit undo/redo history. */
	private readonly editHistory = new EditHistory();
	constructor(
		private readonly sessionId: string,
		document: ProjectDocument,
		userProviders: ProviderSet,
		private readonly hashFactory: (input: string) => Promise<string>,
		private readonly providerSetLease: ProviderSetLease | null,
		private readonly providerCatalog: ProviderCatalog | null,
		private readonly platform: RimeCutPlatform,
		editExecutor: TimelineEditExecutorFn | null,
		private readonly projectTransactionExecutor: ProjectTransactionExecutor | null,
		private readonly projectTransactionHistoryExecutor:
			| InMemoryEngineOptions["projectTransactionHistoryExecutor"]
			| null,
		private readonly exportJobFactory: ExportJobFactory | null,
		private readonly renderExecutor:
			| ((request: SessionRenderRequest) => Promise<void>)
			| null,
		private readonly onDispose: (sessionId: string) => void,
	) {
		this.editExecutor = editExecutor;
		this.document = mergeUserProviders(document, userProviders);
		this.userProviders = userProviders;
		this.providerLeases = new Map(providerSetLease?.leases ?? []);
	}

	describe(): SessionDescriptor {
		const resolution = this.providerResolution();
		return {
			sessionId: this.sessionId,
			state: this.state,
			projectId: this.document.projectId,
			revision: this.document.revision,
			providers: this.liveProviderSet(),
			...(resolution ? { providerResolution: resolution } : {}),
		};
	}

	/**
	 * Diagnosis of the current catalog resolution. Provider ids come from the
	 * live session leases (which follow `selectProvider` swaps), not from the
	 * startup catalog lease map. A startup whole-set fallback stays reported for
	 * every capability whose live lease is still the fallback-produced lease,
	 * including zero-authored-pin baselines; it clears per capability only once
	 * an explicit successful selection superseded that resolution, so a later
	 * honored selection is never described by the stale startup failure.
	 */
	private providerResolution(): SessionDescriptor["providerResolution"] {
		if (!this.providerSetLease) return undefined;
		const startup = this.providerSetLease.resolution;
		const providers: Record<string, string> = {};
		let unresolvedFallback = false;
		for (const [capability, lease] of this.providerLeases) {
			providers[capability] = lease.descriptor.providerId;
			const fallbackProviderId = this.startupFallbackLeases?.get(capability);
			if (
				fallbackProviderId === lease.descriptor.providerId &&
				!this.explicitProviderSelections.has(capability)
			) {
				unresolvedFallback = true;
			}
		}
		const fallback = startup.kind === "fallback" && unresolvedFallback;
		return {
			kind: fallback ? "fallback" : "resolved",
			...(fallback && startup.reason !== undefined
				? { reason: startup.reason }
				: {}),
			providers,
		};
	}

	/**
	 * Live provider identities for execution surfaces. Authored selections
	 * (snapshot) stay untouched when the catalog falls back; here a capability
	 * backed by a lease reports the lease descriptor identity. Opaque config
	 * and extension fields only travel with the identity they were authored
	 * for, so a fallback never receives another provider's config.
	 */
	private liveProviderSet(): ProviderSet {
		if (this.providerLeases.size === 0) return this.document.providers;
		const providers: Record<string, ProviderSelection> = {
			...this.document.providers,
		};
		for (const [capability, lease] of this.providerLeases) {
			const { providerId, capabilityVersion } = lease.descriptor;
			const existing = providers[capability];
			providers[capability] =
				existing?.providerId === providerId
					? { ...existing, providerId, capabilityVersion }
					: { providerId, capabilityVersion };
		}
		return providers;
	}

	async snapshot(): Promise<ProjectDocument> {
		this.assertNotDisposed();
		return structuredClone(this.document);
	}

	selectProvider(
		request: SelectProviderRequest,
	): Promise<ProjectCommandResult> {
		this.assertNotDisposed();
		return this.apply({
			kind: "project.set-provider",
			commandId: `select-${this.document.revision.counter + 1}`,
			expectedRevision: this.document.revision.counter,
			payload: {
				capability: request.capability,
				providerId: request.selection.providerId,
				capabilityVersion: request.selection.capabilityVersion,
				config: request.selection.config,
			},
		});
	}

	async executeEdit(command: TimelineEditCommand): Promise<TimelineEditResult> {
		this.assertNotDisposed();
		return this.enqueue(async () => {
			// No injected executor: contract default semantics.
			if (!this.editExecutor) {
				return this.editFailure(
					command,
					"edit-command-unsupported",
					"timeline edit executor not wired for this session",
				);
			}
			// Idempotent replay (same semantics as apply()).
			const payloadKey = canonicalJsonStringify({
				kind: command.kind,
				sceneId: command.sceneId,
				payload: command.payload,
				recordHistory: command.recordHistory ?? true,
			});
			const cached = this.appliedEditCommands.get(command.commandId);
			if (cached) {
				if (cached.payloadKey !== payloadKey) {
					return this.editFailure(
						command,
						"project-command-rejected",
						`commandId ${command.commandId} was already applied with a different payload`,
					);
				}
				return cached.result;
			}
			// Revision precondition first — identical to apply().
			if (command.expectedRevision !== this.document.revision.counter) {
				return this.editFailure(
					command,
					"project-revision-stale",
					`expected revision ${command.expectedRevision}, actual ${this.document.revision.counter}`,
				);
			}
			if (!this.editHistory.canRecord(command.sceneId)) {
				return this.editFailure(
					command,
					"project-command-rejected",
					"edit group cannot span multiple scenes",
				);
			}
			// Dispatch the injected executor on a JSON draft.
			const draft = structuredClone(this.document) as unknown as Record<
				string,
				unknown
			>;
			const outcome = await this.editExecutor(draft, command);
			if (outcome.status === "rejected") {
				const code =
					outcome.reason === "kind-unsupported"
						? "edit-command-unsupported"
						: "project-command-rejected";
				return this.editFailure(command, code, outcome.detail, {
					reason: outcome.reason as string,
				});
			}
			if (outcome.sceneId !== command.sceneId) {
				return this.editFailure(
					command,
					"project-command-rejected",
					"executor returned a different scene than the command target",
				);
			}
			// The executor's draft is private input only. Commit its validated
			// outcome onto a fresh document, retaining each stored envelope.
			let nextDocument: ProjectDocument;
			let settingsChange: TimelineSettingsChange | undefined;
			const sceneOps: Array<ProjectPatch["ops"][number]> = [];
			const relatedBefore: Record<
				string,
				Record<string, unknown>
			> = Object.create(null);
			const relatedAfter: Record<
				string,
				Record<string, unknown>
			> = Object.create(null);
			try {
				if (
					Object.hasOwn(outcome, "relatedScenes") &&
					!Array.isArray(outcome.relatedScenes)
				)
					throw new Error("relatedScenes must be an array");
				const updates = [
					{ sceneId: outcome.sceneId, scenePayload: outcome.scenePayload },
					...(outcome.relatedScenes ?? []),
				];
				const seen = new Set<string>();
				// Validate the whole outcome before applying even its primary payload.
				for (const update of updates) {
					const payloadId =
						isSettingsObject(update) && isSettingsObject(update.scenePayload)
							? update.scenePayload.id
							: undefined;
					if (
						!isSettingsObject(update) ||
						typeof update.sceneId !== "string" ||
						update.sceneId.length === 0 ||
						seen.has(update.sceneId) ||
						!this.document.scenes.some(
							(scene) => scene.sceneId === update.sceneId,
						) ||
						!isSettingsObject(update.scenePayload) ||
						!isSettingsJson(update.scenePayload) ||
						(payloadId !== undefined && payloadId !== update.sceneId)
					)
						throw new Error("invalid, duplicate, or unknown scene update");
					seen.add(update.sceneId);
				}
				nextDocument = structuredClone(this.document);
				for (const update of updates) {
					const index = nextDocument.scenes.findIndex(
						(scene) => scene.sceneId === update.sceneId,
					);
					const scene = nextDocument.scenes[index];
					const before = scene.payload as Record<string, unknown>;
					const payload =
						"scenePayload" in before
							? {
									...before,
									scenePayload: structuredClone(update.scenePayload),
								}
							: structuredClone(update.scenePayload);
					(nextDocument.scenes as ProjectSceneRef[])[index] = {
						...scene,
						payload,
					};
					sceneOps.push({
						op: "replace",
						path: `/scenes/${index}/payload`,
						value: payload,
					});
					if (update.sceneId !== command.sceneId) {
						relatedBefore[update.sceneId] = before;
						relatedAfter[update.sceneId] = payload;
					}
				}
				if (Object.hasOwn(outcome, "projectSettings")) {
					settingsChange = applyTimelineProjectSettings(
						nextDocument,
						outcome.projectSettings,
						false,
					);
					nextDocument = settingsChange.document;
				}
			} catch (error) {
				return this.editFailure(
					command,
					"project-command-rejected",
					`invalid edited document outcome: ${String(error)}`,
				);
			}
			const semanticEdit =
				command.kind === "timeline.duplicate" ||
				command.kind === "timeline.paste" ||
				command.kind === "timeline.edit-animation" ||
				command.kind === "timeline.edit-retime" ||
				command.kind === "timeline.edit-movement" ||
				(command.kind === "timeline.batch" &&
					command.payload.operations.some(
						(operation) =>
							operation.kind === "timeline.duplicate" ||
							operation.kind === "timeline.paste" ||
							operation.kind === "timeline.edit-animation" ||
							operation.kind === "timeline.edit-retime" ||
							operation.kind === "timeline.edit-movement",
					));
			if (
				semanticEdit &&
				canonicalJsonStringify(nextDocument) ===
					canonicalJsonStringify(this.document)
			) {
				const result: TimelineEditResult = {
					status: "unchanged",
					commandId: command.commandId,
					revision: this.document.revision,
					document: this.document,
					history: this.historyState(),
				};
				this.memoizeEditCommand(command.commandId, payloadKey, result);
				return result;
			}
			if (this.document.revision.counter >= MAX_REVISION_COUNTER) {
				return this.editFailure(
					command,
					"project-command-rejected",
					"project revision counter exhausted",
					{ reason: "revision-exhausted" },
				);
			}
			const counter = this.document.revision.counter + 1;
			const hash = await this.hashFactory(
				canonicalJsonStringify({
					commandId: command.commandId,
					kind: command.kind,
					counter,
					payload: command.payload,
				}),
			);
			const nextRevision: ProjectRevision = { counter, hash };
			nextDocument = { ...nextDocument, revision: nextRevision };
			const patch: ProjectPatch = {
				ops: [...sceneOps, ...(settingsChange?.ops ?? [])],
			};
			let result: Extract<TimelineEditResult, { status: "applied" }> = {
				status: "applied",
				commandId: command.commandId,
				nextRevision,
				patch,
				undoToken: `undo-${command.commandId}`,
				document: nextDocument,
			};
			const beforePayload = this.document.scenes.find(
				(scene) => scene.sceneId === command.sceneId,
			)?.payload as Record<string, unknown> | undefined;
			const primaryScene = nextDocument.scenes.find(
				(scene) => scene.sceneId === command.sceneId,
			);
			if (!primaryScene) {
				return this.editFailure(
					command,
					"project-command-rejected",
					`scene ${command.sceneId} vanished during edit`,
				);
			}
			const previousProviders = this.document.providers;
			this.document = nextDocument;
			// Unrecorded commits still fork redo, but never push or merge history.
			if (command.recordHistory === false) this.editHistory.clearRedo();
			else if (beforePayload) {
				this.editHistory.push({
					undoToken: result.undoToken,
					commandIds: [command.commandId],
					sceneId: command.sceneId,
					before: beforePayload,
					after: primaryScene.payload as Record<string, unknown>,
					relatedBefore: Object.keys(relatedBefore).length
						? relatedBefore
						: undefined,
					relatedAfter: Object.keys(relatedAfter).length
						? relatedAfter
						: undefined,
					beforeSettings: settingsChange?.before,
					afterSettings: settingsChange?.after,
					mergeKey: command.mergeKey,
				});
			}
			const history = this.historyState();
			result = {
				...result,
				...(command.recordHistory === false || !history.undoToken
					? {}
					: { undoToken: history.undoToken }),
				history,
			};
			this.memoizeEditCommand(command.commandId, payloadKey, result);
			this.emit({
				type: "project-patched",
				revision: nextRevision,
				patch,
			});
			this.emitProviderDelta(previousProviders, nextDocument.providers);
			return result;
		});
	}

	/**
	 * Task 2.1: undo the last edit entry by re-applying its before
	 * payload as a fresh internal edit (new revision — monotonic, no
	 * time travel). Selection/UI side-effects stay host-side.
	 */
	async undoEdit(): Promise<TimelineEditResult> {
		this.assertNotDisposed();
		return this.enqueue(async () => {
			const scoped = this.editHistory.peekSessionUndo();
			if (!scoped) return this.historyFailure("nothing to undo");
			if (scoped.scope === "document") {
				const result = await this.reapplyDocumentHistory(scoped.entry, "undo");
				if (result.status === "applied" || result.status === "unchanged") {
					this.editHistory.popSessionUndo();
					return { ...result, history: this.historyState() };
				}
				return result;
			}
			const result = await this.reapplyScenePayload(
				scoped.entry,
				`undo:${scoped.entry.undoToken}`,
				scoped.entry.beforeSettings,
			);
			if (result.status === "applied" || result.status === "unchanged") {
				this.editHistory.popUndo();
				return { ...result, history: this.historyState() };
			}
			return result;
		});
	}

	/** Task 2.1: redo the last undone entry. */
	async redoEdit(): Promise<TimelineEditResult> {
		this.assertNotDisposed();
		return this.enqueue(async () => {
			const scoped = this.editHistory.peekSessionRedo();
			if (!scoped) return this.historyFailure("nothing to redo");
			if (scoped.scope === "document") {
				const result = await this.reapplyDocumentHistory(scoped.entry, "redo");
				if (result.status === "applied" || result.status === "unchanged") {
					this.editHistory.popSessionRedo();
					return { ...result, history: this.historyState() };
				}
				return result;
			}
			const result = await this.reapplyScenePayload(
				scoped.entry,
				`redo:${scoped.entry.undoToken}`,
				scoped.entry.afterSettings,
			);
			if (result.status === "applied" || result.status === "unchanged") {
				this.editHistory.popRedo();
				return { ...result, history: this.historyState() };
			}
			return result;
		});
	}

	/** Task 2.1: group subsequent edits until endEditGroup so one
	 * undo reverts them together. The label is metadata only. */
	async beginEditGroup(label: string): Promise<void> {
		this.assertNotDisposed();
		return this.enqueue(async () => {
			if (!this.editHistory.beginEditGroup(label)) {
				throw makeError(
					"project-command-rejected",
					"an edit group is already open",
					{ sessionId: this.sessionId },
				);
			}
		});
	}

	async endEditGroup(): Promise<void> {
		this.assertNotDisposed();
		return this.enqueue(async () => {
			this.editHistory.endEditGroup();
		});
	}

	private historyFailure(message: string, reason?: string): TimelineEditResult {
		return {
			status: "failed",
			commandId: "history",
			error: {
				code: "project-command-rejected",
				message,
				detail: reason ? { reason } : {},
			},
		};
	}

	private async reapplyDocumentHistory(
		entry: DocumentHistoryEntry,
		direction: "undo" | "redo",
	): Promise<TimelineEditResult> {
		if (!this.projectTransactionHistoryExecutor)
			return this.historyFailure(
				"project transaction history executor not wired",
			);
		let outcome: ProjectTransactionOutcome;
		try {
			outcome = await this.projectTransactionHistoryExecutor(
				structuredClone(this.document),
				entry.delta,
				direction,
			);
		} catch (error) {
			return this.historyFailure(
				error instanceof Error ? error.message : String(error),
			);
		}
		if (outcome.status === "rejected")
			return this.historyFailure(outcome.detail, outcome.reason);
		const commandId = `${direction}:${entry.undoToken}`;
		if (outcome.status === "unchanged")
			return {
				status: "unchanged",
				commandId,
				revision: this.document.revision,
				document: this.document,
				history: this.historyState(),
			};
		let next: ProjectDocument;
		let patch: ProjectPatch;
		try {
			next = applyDocumentDelta(this.document, outcome.delta);
			validateTransactionDocumentOutcome(
				this.document,
				next,
				outcome.document,
				entry.delta.changes.some((change) => change.path === "/media"),
			);
			patch = patchFromDocumentDelta(outcome.delta);
		} catch (error) {
			return this.historyFailure(
				error instanceof Error ? error.message : String(error),
			);
		}
		if (this.document.revision.counter >= MAX_REVISION_COUNTER)
			return this.historyFailure(
				"project revision counter exhausted",
				"revision-exhausted",
			);
		const counter = this.document.revision.counter + 1;
		const hash = await this.hashFactory(
			canonicalJsonStringify({
				commandId,
				kind: "history.reapply-document",
				counter,
				payload: outcome.delta,
			}),
		);
		const nextRevision: ProjectRevision = { counter, hash };
		next = { ...next, revision: nextRevision };
		const previousProviders = this.document.providers;
		this.document = next;
		this.emit({ type: "project-patched", revision: nextRevision, patch });
		this.emitProviderDelta(previousProviders, next.providers);
		return {
			status: "applied",
			commandId,
			nextRevision,
			patch,
			undoToken: entry.undoToken,
			document: next,
			history: this.historyState(),
		};
	}

	/** Re-apply a stored scene payload through the normal edit commit
	 * path (revision bump + events) — the undo/redo mechanism. */
	private async reapplyScenePayload(
		entry: EditHistoryEntry,
		commandId: string,
		settings?: TimelineProjectSettings,
	): Promise<TimelineEditResult> {
		if (!this.editExecutor) {
			return this.historyFailure("timeline edit executor not wired");
		}
		const undo = commandId.startsWith("undo:");
		const expectedPayload = undo ? entry.after : entry.before;
		const desiredPayload = undo ? entry.before : entry.after;
		const expectedRelated = undo ? entry.relatedAfter : entry.relatedBefore;
		const desiredRelated = undo ? entry.relatedBefore : entry.relatedAfter;
		const scenes = structuredClone(this.document.scenes) as unknown as Array<
			Record<string, unknown>
		>;
		const target = scenes.find((scene) => scene.sceneId === entry.sceneId);
		if (!target) {
			return this.historyFailure(
				`scene ${entry.sceneId} vanished since the edit`,
			);
		}
		if (
			canonicalJsonStringify(target.payload) !==
			canonicalJsonStringify(expectedPayload)
		) {
			return this.historyFailure("scene changed outside timeline edit history");
		}
		const relatedTargets: Array<{
			readonly sceneId: string;
			readonly scene: Record<string, unknown>;
			readonly desired: Record<string, unknown>;
		}> = [];
		for (const [sceneId, expected] of Object.entries(expectedRelated ?? {})) {
			const relatedTarget = scenes.find((scene) => scene.sceneId === sceneId);
			const desired = desiredRelated?.[sceneId];
			if (!relatedTarget || !desired) {
				return this.historyFailure(
					`related scene ${sceneId} vanished since the edit`,
				);
			}
			if (
				canonicalJsonStringify(relatedTarget.payload) !==
				canonicalJsonStringify(expected)
			) {
				return this.historyFailure(
					"related scene changed outside timeline edit history",
				);
			}
			relatedTargets.push({ sceneId, scene: relatedTarget, desired });
		}
		for (const sceneId of Object.keys(desiredRelated ?? {})) {
			if (!expectedRelated?.[sceneId]) {
				return this.historyFailure("related scene history is incomplete");
			}
		}
		target.payload = structuredClone(desiredPayload);
		for (const { scene, desired } of relatedTargets) {
			scene.payload = structuredClone(desired);
		}
		if (this.document.revision.counter >= MAX_REVISION_COUNTER) {
			return this.historyFailure(
				"project revision counter exhausted",
				"revision-exhausted",
			);
		}
		const counter = this.document.revision.counter + 1;
		const hash = await this.hashFactory(
			canonicalJsonStringify({
				commandId,
				kind: "history.reapply",
				counter,
				payload: desiredPayload,
			}),
		);
		const nextRevision: ProjectRevision = { counter, hash };
		let nextDocument: ProjectDocument = {
			...structuredClone(this.document),
			scenes: scenes as unknown as ProjectDocument["scenes"],
			revision: nextRevision,
		};
		let settingsOps: ProjectPatch["ops"] = [];
		if (settings !== undefined) {
			try {
				const opposite = undo ? entry.afterSettings : entry.beforeSettings;
				const replay = historyProjectSettings(nextDocument, settings, opposite);
				const change = applyTimelineProjectSettings(nextDocument, replay, true);
				nextDocument = change.document;
				settingsOps = change.ops;
			} catch (error) {
				return this.historyFailure(
					`invalid stored project settings: ${String(error)}`,
				);
			}
		}
		const primaryIndex = scenes.indexOf(target);
		const patch: ProjectPatch = {
			ops: [
				{
					op: "replace",
					path: `/scenes/${primaryIndex}/payload`,
					value: target.payload,
				},
				...relatedTargets.map(({ scene }) => ({
					op: "replace" as const,
					path: `/scenes/${scenes.indexOf(scene)}/payload`,
					value: scene.payload,
				})),
				...settingsOps,
			],
		};
		const result: TimelineEditResult = {
			status: "applied",
			commandId,
			nextRevision,
			patch,
			undoToken: entry.undoToken,
			document: nextDocument,
			history: this.historyState(),
		};
		const previousProviders = this.document.providers;
		this.document = nextDocument;
		this.emit({
			type: "project-patched",
			revision: nextRevision,
			patch,
		});
		this.emitProviderDelta(previousProviders, nextDocument.providers);
		return result;
	}

	private memoizeEditCommand(
		commandId: string,
		payloadKey: string,
		result: TimelineEditResult,
	): void {
		this.appliedEditCommands.delete(commandId);
		this.appliedEditCommands.set(commandId, { payloadKey, result });
		while (
			this.appliedEditCommands.size >
			InMemoryHeadlessSession.APPLIED_COMMAND_LIMIT
		) {
			const oldest = this.appliedEditCommands.keys().next().value;
			if (oldest === undefined) break;
			this.appliedEditCommands.delete(oldest);
		}
	}

	private editFailure(
		command: TimelineEditCommand,
		code: EngineErrorCode,
		message: string,
		detail?: EngineErrorDetail,
	): TimelineEditResult {
		return {
			status: "failed",
			commandId: command.commandId,
			error: { code, message, detail: detail ?? {} },
		};
	}
	export(request: ExportJobRequest): ExportJob {
		this.assertNotDisposed();
		if (
			request.documentRevision !== undefined &&
			request.documentRevision !== this.document.revision.counter
		) {
			return createFailedExportJob(
				request,
				makeError(
					"export-failed",
					"export document revision does not match the captured document",
					{
						jobId: request.jobId,
						requestedRevision: request.documentRevision,
						capturedRevision: this.document.revision.counter,
					},
				),
			);
		}
		if (this.providerTransitioning) {
			return createFailedExportJob(
				request,
				makeError(
					"export-failed",
					"provider transition in progress; retry export after it completes",
					{ sessionId: this.sessionId, jobId: request.jobId },
				),
			);
		}
		// Reject duplicate live identity before any host IO. `exportJobs`
		// releases an id only when the consumer observes its terminal result
		// (trackExportJob); `pendingExportJobs` covers the factory window.
		if (
			this.exportJobs.has(request.jobId) ||
			this.pendingExportJobs.has(request.jobId)
		) {
			return createFailedExportJob(
				request,
				makeError(
					"export-failed",
					`export job already active: ${request.jobId}`,
					{ sessionId: this.sessionId, jobId: request.jobId },
				),
			);
		}
		if (!this.exportJobFactory) {
			return createFailedExportJob(
				request,
				makeError(
					"provider-unavailable",
					"no export IO host is attached to this session",
					{ sessionId: this.sessionId, jobId: request.jobId },
				),
			);
		}
		const document = deepFreeze(structuredClone(this.document));
		// Execution binds the live leases, which may legitimately differ from
		// the authored picks (whole-set fallback). Opaque config only travels
		// with the identity it was authored for.
		const providerSet = deepFreeze(structuredClone(this.liveProviderSet()));
		this.pendingExportJobs.add(request.jobId);
		try {
			const job = this.exportJobFactory({ request, document, providerSet });
			return this.trackExportJob(job);
		} catch (error) {
			return createFailedExportJob(
				request,
				makeError("export-failed", String(error), { jobId: request.jobId }),
			);
		} finally {
			this.pendingExportJobs.delete(request.jobId);
		}
	}

	/** Keep the job visible to disposal without widening the public API. */
	private trackExportJob(job: ExportJob): ExportJob {
		this.exportJobs.set(job.jobId, job);
		const settle = (): void => {
			if (this.exportJobs.get(job.jobId) === job) {
				this.exportJobs.delete(job.jobId);
			}
		};
		return {
			jobId: job.jobId,
			get status() {
				return job.status;
			},
			cancel: () => job.cancel(),
			progress: (listener) => job.progress(listener),
			result: () =>
				job.result().then(
					(result) => {
						settle();
						return result;
					},
					(error: unknown) => {
						settle();
						throw error;
					},
				),
		};
	}

	/**
	 * Cancel every live job, then wait for its terminal result, so provider
	 * leases are not released while export IO still owns them.
	 */
	private async drainExportJobs(): Promise<void> {
		let firstError: unknown;
		try {
			for (const job of [...this.exportJobs.values()]) {
				try {
					await job.cancel();
				} catch (error) {
					firstError ??= error;
				}
				try {
					await job.result();
				} catch (error) {
					firstError ??= error;
				}
			}
		} finally {
			this.exportJobs.clear();
		}
		if (firstError) throw firstError;
	}

	async attachSurface(surface: RenderSurfaceDescriptor): Promise<void> {
		this.assertNotDisposed();
		if (surface.width <= 0 || surface.height <= 0 || surface.version !== 1) {
			throw makeError("render-failed", "invalid render surface descriptor", {
				surfaceId: surface.surfaceId,
			});
		}
		this.surfaces.set(surface.surfaceId, surface);
	}

	async detachSurface(surfaceId: string): Promise<void> {
		this.assertNotDisposed();
		this.surfaces.delete(surfaceId);
	}

	async openMedia(source: MediaSourceDescriptor): Promise<MediaHandle> {
		this.assertNotDisposed();
		if (this.media.has(source.mediaId)) {
			throw makeError(
				"media-source-unreadable",
				`media already open: ${source.mediaId}`,
				{
					mediaId: source.mediaId,
				},
			);
		}
		this.media.set(source.mediaId, source);
		return { mediaId: source.mediaId, descriptorVersion: 1 };
	}

	async updateMediaMetadata(
		mediaId: string,
		metadata: Readonly<Record<string, unknown>>,
	): Promise<void> {
		this.assertNotDisposed();
		const source = this.media.get(mediaId);
		if (!source) {
			throw makeError("media-source-unreadable", `media not open: ${mediaId}`, {
				mediaId,
			});
		}
		this.media.set(mediaId, {
			...source,
			telemetry: { ...source.telemetry, ...metadata },
		});
	}

	async closeMedia(mediaId: string): Promise<void> {
		this.assertNotDisposed();
		if (!this.media.delete(mediaId)) {
			throw makeError("media-source-unreadable", `media not open: ${mediaId}`, {
				mediaId,
			});
		}
	}

	async releaseFrame(frameId: string): Promise<void> {
		this.frames.delete(frameId);
	}

	async initialize(signal?: AbortSignal): Promise<void> {
		this.assertNotDisposed();
		if (this.state !== "created") {
			throw makeError("session-invalid", "session already initialized", {
				sessionId: this.sessionId,
			});
		}
		this.transition("initializing");
		if (signal?.aborted) {
			await this.disposeProviderLeases();
			this.transition("disposed");
			throw makeError("session-cancelled", "initialize aborted", {
				sessionId: this.sessionId,
			});
		}
		if (this.providerSetLease) {
			try {
				await this.providerSetLease.activate();
				this.providerLeases.clear();
				for (const [capability, lease] of this.providerSetLease.leases) {
					this.providerLeases.set(capability, lease);
				}
				if (this.providerSetLease.resolution.kind === "fallback") {
					this.startupFallbackLeases = new Map(
						[...this.providerLeases].map(([capability, lease]) => [
							capability,
							lease.descriptor.providerId,
						]),
					);
				}
			} catch (error) {
				this.providerLeases.clear();
				this.transition("disposed");
				throw makeError("provider-init-failed", "provider activation failed", {
					sessionId: this.sessionId,
					cause: error instanceof Error ? error.message : String(error),
				});
			}
		}
		bindActiveProviderLeases(this, this.providerLeases);
		this.transition("ready");
	}

	async apply(command: ProjectCommand): Promise<ProjectCommandResult> {
		return this.enqueue(async () => {
			// Task 0.3 idempotency: an APPLIED commandId replays its
			// cached result (no dispatch, no revision bump) when the
			// payload matches; the same id with a different payload is
			// a protocol violation, not a retry.
			const payloadKey = canonicalJsonStringify({
				kind: command.kind,
				payload: command.payload,
			});
			const cached = this.appliedCommands.get(command.commandId);
			if (cached) {
				if (cached.payloadKey !== payloadKey) {
					return failure(command, "project-command-rejected", {
						cause: `commandId ${command.commandId} was already applied with a different payload`,
					});
				}
				return cached.result;
			}
			this.assertNotDisposed();
			const handler = COMMAND_HANDLERS[command.kind];
			if (command.kind === "project.transaction") {
				return this.applyProjectTransaction(command, payloadKey);
			}
			if (!handler) {
				return failure(command, "project-command-rejected", {
					cause: `unknown command kind: ${command.kind}`,
				});
			}
			if (command.expectedRevision !== this.document.revision.counter) {
				return failure(command, "project-revision-stale", {
					cause: `expected revision ${command.expectedRevision}, actual ${this.document.revision.counter}`,
				});
			}
			const providerChange =
				command.kind === "project.set-provider" ||
				command.kind === "project.set-providers" ||
				command.kind === "project.clear-provider";
			if (providerChange) {
				const liveExport =
					this.pendingExportJobs.size > 0 ||
					[...this.exportJobs.values()].some(
						(job) => job.status === "queued" || job.status === "running",
					);
				if (liveExport)
					return failure(command, "project-command-rejected", {
						cause:
							"provider set is bound to an active export; wait for its terminal result",
					});
				this.providerTransitioning = true;
			}
			try {
				let next: { document: ProjectDocument; patch: ProjectPatch };
				try {
					next = await handler({
						session: this,
						command,
						document: this.document,
					});
				} catch (error) {
					return failure(command, "project-command-rejected", {
						cause: error instanceof Error ? error.message : String(error),
					});
				}
				if (this.document.revision.counter >= MAX_REVISION_COUNTER) {
					return failure(command, "project-command-rejected", {
						cause: "project revision counter exhausted",
						reason: "revision-exhausted",
					});
				}
				const nextRevision = await this.nextRevision(command);
				const document: ProjectDocument = {
					...next.document,
					revision: nextRevision,
				};
				const switched: {
					capability: string;
					oldLease: ProviderLease | undefined;
					candidate: ProviderLease;
				}[] = [];
				const providerChangeSet =
					command.kind === "project.set-providers" ||
					command.kind === "project.set-provider";
				if (providerChangeSet && this.providerCatalog) {
					const selections =
						command.kind === "project.set-providers"
							? requireObject(command.payload.providers)
							: { [String(command.payload.capability)]: command.payload };
					const affectedOldLeases: ProviderLease[] = [];
					const activated: ProviderLease[] = [];
					let stage = "acquire";
					try {
						for (const capability of Object.keys(selections).sort()) {
							const selection = requireObject(selections[capability]);
							const providerId = normalizeProviderId(
								requireString(selection.providerId, "providerId"),
							);
							const oldLease = this.providerLeases.get(capability);
							if (oldLease?.descriptor.providerId === providerId) {
								if (
									oldLease.descriptor.capabilityVersion !==
									document.providers[capability]?.capabilityVersion
								)
									throw new Error("provider capability version mismatch");
								continue;
							}
							const candidate = await this.providerCatalog.acquireOne({
								sessionId: this.sessionId,
								platform: this.platform,
								capability,
								providerId,
							});
							switched.push({ capability, oldLease, candidate });
							if (
								candidate.descriptor.capabilityVersion !==
								document.providers[capability]?.capabilityVersion
							)
								throw new Error("provider capability version mismatch");
						}
						stage = "compatibility";
						const proposed = new Map(
							[...this.providerLeases].map(([key, lease]) => [
								key,
								lease.descriptor,
							]),
						);
						for (const item of switched)
							proposed.set(item.capability, item.candidate.descriptor);
						this.providerCatalog.validateProviderSet(proposed);
						stage = "activation";
						for (const item of switched) {
							if (item.oldLease) {
								affectedOldLeases.push(item.oldLease);
								await item.oldLease.drain();
							}
						}
						for (const item of switched) {
							if (item.oldLease) {
								await item.oldLease.deactivate();
							}
						}
						for (const item of switched) {
							activated.push(item.candidate);
							await item.candidate.activate();
						}
					} catch (error) {
						const cleanup: unknown[] = [];
						const recovery: unknown[] = [];
						for (const candidate of activated.reverse()) {
							try {
								await candidate.drain();
								await candidate.deactivate();
							} catch (e) {
								cleanup.push(e);
							}
						}
						for (const item of [...switched].reverse()) {
							try {
								await item.candidate.dispose();
							} catch (e) {
								cleanup.push(e);
							}
						}
						for (const old of affectedOldLeases) {
							try {
								await old.activate();
							} catch (e) {
								recovery.push(e);
							}
						}
						const recoveryFailed = recovery.length > 0;
						if (recoveryFailed) {
							try {
								await this.disposeUnderQueue();
							} catch (e) {
								cleanup.push(e);
							}
						}
						const message = (value: unknown) =>
							value instanceof Error ? value.message : String(value);
						const result = failure(
							command,
							stage === "activation"
								? "provider-init-failed"
								: "provider-unavailable",
							{
								cause: message(error),
								cleanupCause: cleanup.map(message).join("; "),
								recoveryCause: recovery.map(message).join("; "),
								recoveryFailed,
								committed: false,
							},
						);
						if (recoveryFailed)
							this.memoizeAppliedCommand(command.commandId, payloadKey, result);
						return result;
					}
				}
				const previousProviders = this.document.providers;
				this.document = document;
				this.editHistory.retainScenes(
					new Set(document.scenes.map((scene) => scene.sceneId)),
				);
				for (const item of switched)
					this.providerLeases.set(item.capability, item.candidate);
				bindActiveProviderLeases(this, this.providerLeases);
				if (providerChangeSet) {
					const capabilities =
						command.kind === "project.set-providers"
							? Object.keys(requireObject(command.payload.providers))
							: [String(command.payload.capability)];
					for (const capability of capabilities)
						this.explicitProviderSelections.add(capability);
				}
				this.emit({
					type: "project-patched",
					revision: nextRevision,
					patch: next.patch,
				});
				this.emitProviderDelta(previousProviders, document.providers);
				// Publish the committed state before releasing the old lease.
				const disposalErrors: unknown[] = [];
				for (const item of switched) {
					try {
						await item.oldLease?.dispose();
					} catch (e) {
						disposalErrors.push(e);
					}
				}
				if (disposalErrors.length) {
					try {
						throw new AggregateError(
							disposalErrors,
							"old provider disposal failed",
						);
					} catch (error) {
						const committedFailure = failure(command, "provider-disposed", {
							cause: error instanceof Error ? error.message : String(error),
							committed: true,
							revision: nextRevision.counter,
						});
						this.memoizeAppliedCommand(
							command.commandId,
							payloadKey,
							committedFailure,
						);
						this.disposal = Promise.reject(error);
						void this.disposal.catch(() => {});
						try {
							await this.disposeUnderQueue();
						} catch {
							/* fatal state is already established */
						}
						return committedFailure;
					}
				}
				const appliedResult: ProjectCommandResult = {
					status: "applied",
					commandId: command.commandId,
					nextRevision,
					patch: next.patch,
					document,
				};
				// Task 0.3: memoise the applied result for replay (bounded LRU).
				this.memoizeAppliedCommand(
					command.commandId,
					payloadKey,
					appliedResult,
				);
				return appliedResult;
			} finally {
				if (providerChange) this.providerTransitioning = false;
			}
		});
	}
	private async applyProjectTransaction(
		command: ProjectCommand,
		payloadKey: string,
	): Promise<ProjectCommandResult> {
		const payload = parseProjectTransactionPayload(command.payload);
		if (!this.projectTransactionExecutor)
			return failure(command, "project-command-rejected", {
				cause: "project transaction executor not wired",
			});
		if (command.expectedRevision !== this.document.revision.counter)
			return failure(command, "project-revision-stale", {
				cause: `expected revision ${command.expectedRevision}, actual ${this.document.revision.counter}`,
			});
		if (payload?.history === "record" && !this.editHistory.canRecordDocument())
			return transactionFailure(command, GROUP_OPEN_ERROR);
		const before = structuredClone(this.document);
		let outcome: ProjectTransactionOutcome;
		try {
			outcome = await this.projectTransactionExecutor(
				structuredClone(before),
				command.payload,
			);
		} catch (error) {
			return failure(command, "project-command-rejected", {
				cause: error instanceof Error ? error.message : String(error),
			});
		}
		if (outcome.status === "rejected")
			return transactionFailure(command, outcome.detail, {
				reason: outcome.reason,
				operationIndex: outcome.operationIndex,
			});
		if (!payload)
			return transactionFailure(command, "invalid project.transaction payload");
		if (outcome.status === "unchanged") {
			const result: ProjectCommandResult = {
				status: "unchanged",
				commandId: command.commandId,
				revision: this.document.revision,
				document: this.document,
				history: this.historyState(),
			};
			this.memoizeAppliedCommand(command.commandId, payloadKey, result);
			return result;
		}
		let next: ProjectDocument;
		let patch: ProjectPatch;
		try {
			next = applyDocumentDelta(before, outcome.delta);
			validateTransactionDocumentOutcome(
				before,
				next,
				outcome.document,
				payload.payloadVersion === 2 &&
					payload.operations.some(
						(operation) =>
							operation.op === "media.import" ||
							operation.op === "media.remove",
					),
			);
			patch = patchFromDocumentDelta(outcome.delta);
		} catch (error) {
			return failure(command, "project-command-rejected", {
				cause: error instanceof Error ? error.message : String(error),
			});
		}
		if (
			payload.history === "none" &&
			!isPresentationOnlyDelta(outcome.delta) &&
			!this.editHistory.canRecordDocument()
		)
			return transactionFailure(command, GROUP_OPEN_ERROR);

		if (this.document.revision.counter >= MAX_REVISION_COUNTER)
			return transactionFailure(command, "project revision counter exhausted", {
				reason: "revision-exhausted",
			});
		const nextRevision = await this.nextRevision(command);
		next = { ...next, revision: nextRevision };
		const previousProviders = this.document.providers;
		this.document = next;
		if (payload.history === "record")
			this.editHistory.pushDocument({
				undoToken: `undo-${command.commandId}`,
				commandIds: [command.commandId],
				delta: outcome.delta,
			});
		else if (!isPresentationOnlyDelta(outcome.delta)) {
			this.editHistory.clearRedo();
			this.editHistory.terminateMerge();
		}
		this.emit({ type: "project-patched", revision: nextRevision, patch });
		this.emitProviderDelta(previousProviders, next.providers);
		const result: ProjectCommandResult = {
			status: "applied",
			commandId: command.commandId,
			nextRevision,
			patch,
			document: next,
			undoToken:
				payload.history === "record" ? `undo-${command.commandId}` : undefined,
			history: this.historyState(),
		};
		this.memoizeAppliedCommand(command.commandId, payloadKey, result);
		return result;
	}

	private historyState(): ProjectHistoryState {
		const state = this.editHistory.describe();
		const undo = this.editHistory.peekSessionUndo();
		const redo = this.editHistory.peekSessionRedo();
		return {
			undoDepth: state.undoDepth,
			redoDepth: state.redoDepth,
			undoToken: undo?.entry.undoToken,
			redoToken: redo?.entry.undoToken,
		};
	}

	private memoizeAppliedCommand(
		commandId: string,
		payloadKey: string,
		result: ProjectCommandResult,
	): void {
		this.appliedCommands.delete(commandId);
		this.appliedCommands.set(commandId, { payloadKey, result });
		while (
			this.appliedCommands.size > InMemoryHeadlessSession.APPLIED_COMMAND_LIMIT
		) {
			const oldest = this.appliedCommands.keys().next().value;
			if (oldest === undefined) break;
			this.appliedCommands.delete(oldest);
		}
	}

	async render(request: SessionRenderRequest): Promise<SessionRenderResult> {
		this.assertNotDisposed();
		if (!this.surfaces.has(request.surfaceId)) {
			throw makeError(
				"render-failed",
				`render surface not attached: ${request.surfaceId}`,
				{
					surfaceId: request.surfaceId,
				},
			);
		}
		if (this.state !== "ready") {
			throw makeError("session-busy", `cannot render while ${this.state}`, {
				sessionId: this.sessionId,
			});
		}
		return this.enqueue(async () => {
			if (this.state !== "ready") {
				throw makeError("session-busy", `cannot render while ${this.state}`, {
					sessionId: this.sessionId,
				});
			}
			this.transition("rendering");
			try {
				if (request.signal?.aborted) {
					throw makeError("render-cancelled", "render aborted", {
						sessionId: this.sessionId,
					});
				}
				if (this.renderExecutor) await this.renderExecutor(request);
				return {
					sessionId: this.sessionId,
					surfaceId: request.surfaceId,
					revision: this.document.revision,
					frames: [],
					providers: this.liveProviderSet(),
				};
			} finally {
				if ((this.state as SessionLifecycleState) === "rendering") {
					this.transition("ready");
				}
			}
		});
	}

	subscribe(listener: (event: SessionEvent) => void): SessionSubscription {
		this.listeners.add(listener);
		return {
			unsubscribe: () => {
				this.listeners.delete(listener);
			},
		};
	}

	dispose(): Promise<void> {
		if (this.disposal) return this.disposal;
		if (this.state === "disposed") return Promise.resolve();
		this.disposal = this.enqueue(async () => this.disposeUnderQueue());
		return this.disposal;
	}

	private async disposeUnderQueue(): Promise<void> {
		if (this.state === "disposed") return;
		this.transition("disposing");
		let cleanupError: unknown;
		try {
			try {
				await this.drainExportJobs();
			} catch (error) {
				cleanupError ??= error;
			}
		} finally {
			unbindActiveProviderLeases(this);
			for (const lease of this.providerLeases.values()) {
				try {
					await lease.deactivate();
				} catch (error) {
					cleanupError ??= error;
				}
			}
			try {
				await this.disposeProviderLeases();
			} catch (error) {
				cleanupError ??= error;
			}
		}
		this.media.clear();
		this.frames.clear();
		this.surfaces.clear();
		this.listeners.clear();
		this.exportJobs.clear();
		this.transition("disposed");
		this.onDispose(this.sessionId);
		if (cleanupError) {
			throw makeError("provider-disposed", "provider cleanup failed", {
				sessionId: this.sessionId,
				cause:
					cleanupError instanceof Error
						? cleanupError.message
						: String(cleanupError),
			});
		}
	}

	private async disposeProviderLeases(): Promise<void> {
		let firstError: unknown;
		for (const lease of this.providerLeases.values()) {
			try {
				await lease.dispose();
			} catch (error) {
				firstError ??= error;
			}
		}
		this.providerLeases.clear();
		if (firstError) throw firstError;
	}

	private assertNotDisposed(): void {
		if (
			this.disposal ||
			this.state === "disposed" ||
			this.state === "disposing"
		) {
			throw makeError("session-disposed", "session already disposed", {
				sessionId: this.sessionId,
			});
		}
	}

	private enqueue<T>(task: () => Promise<T>): Promise<T> {
		const next = this.commandChain.then(task, task);
		this.commandChain = next.then(
			() => undefined,
			() => undefined,
		);
		return next;
	}
	private async nextRevision(
		command: ProjectCommand,
	): Promise<ProjectRevision> {
		const counter = this.document.revision.counter + 1;
		const hashInput = canonicalJsonStringify({
			commandId: command.commandId,
			kind: command.kind,
			counter,
			payload: command.payload,
		});
		const hash = await this.hashFactory(hashInput);
		return { counter, hash };
	}

	private transition(next: SessionLifecycleState): void {
		if (this.state === next) return;
		this.state = next;
		this.emit({ type: "state-changed", next });
	}

	private emit(event: SessionEvent): void {
		for (const listener of Array.from(this.listeners)) {
			try {
				listener(event);
			} catch {
				// Listeners misbehaving must not break the session.
			}
		}
	}

	private emitProviderDelta(previous: ProviderSet, next: ProviderSet): void {
		const capabilities = new Set([
			...Object.keys(previous),
			...Object.keys(next),
		]);
		for (const capability of capabilities) {
			const before = previous[capability]?.providerId;
			const after = next[capability]?.providerId;
			if (before === after) continue;
			if (after !== undefined) {
				this.emit({ type: "provider-changed", capability, providerId: after });
			}
		}
	}

	/** Package-private view used by command handlers. */
	get userProviderLock(): ProviderSet {
		return this.userProviders;
	}
}

const TRANSACTION_PATHS: Readonly<Record<string, true>> = {
	"/scenes": true,
	"/media": true,
	"/currentSceneId": true,
	"/timeline/durationMicroseconds": true,
	"/timeline/frameRateNumerator": true,
	"/timeline/frameRateDenominator": true,
	"/renderSettings": true,
	"/renderSettings/width": true,
	"/renderSettings/height": true,
	"/renderSettings/background": true,
	"/renderSettings/canvasSizeMode": true,
	"/renderSettings/lastCustomCanvasSize": true,
	"/renderSettings/originalCanvasSize": true,
	"/renderSettings/extensions": true,
	"/metadata/title": true,
	"/metadata/updatedAtMs": true,
};

function presenceAt(
	document: ProjectDocument,
	path: string,
): DocumentValuePresence {
	const parts = path
		.slice(1)
		.split("/")
		.map((part) => part.replace(/~1/g, "/").replace(/~0/g, "~"));
	let value: unknown = document;
	for (const part of parts) {
		if (!isSettingsObject(value) || !Object.hasOwn(value, part))
			return { present: false };
		value = value[part];
	}
	return { present: true, value: structuredClone(value) };
}

function applyDocumentDelta(
	document: ProjectDocument,
	delta: DocumentDelta,
): ProjectDocument {
	const changes = delta.changes;
	if (!Array.isArray(changes) || changes.length > 1024)
		throw new Error("invalid transaction delta changes");
	const seen = new Set<string>();
	for (const change of changes) {
		if (
			!isSettingsObject(change) ||
			typeof change.path !== "string" ||
			Object.keys(change).some(
				(key) => !["path", "before", "after"].includes(key),
			) ||
			!isSettingsObject(change.before) ||
			!isSettingsObject(change.after)
		)
			throw new Error(
				`invalid transaction delta change: ${String(change.path)}`,
			);
		for (const [label, presence] of [
			["before", change.before],
			["after", change.after],
		] as const) {
			if (
				Object.keys(presence).some(
					(key) => key !== "present" && key !== "value",
				) ||
				typeof presence.present !== "boolean" ||
				presence.present !== Object.hasOwn(presence, "value") ||
				(presence.present && !isSettingsJson(presence.value))
			)
				throw new Error(
					`invalid transaction delta ${label} presence: ${change.path}`,
				);
		}
		if (!TRANSACTION_PATHS[change.path] || seen.has(change.path))
			throw new Error(`invalid transaction delta path: ${change.path}`);
		if (!change.before || typeof change.before.present !== "boolean")
			throw new Error(
				`invalid transaction delta before presence: ${change.path}`,
			);
		if (!change.after || typeof change.after.present !== "boolean")
			throw new Error(
				`invalid transaction delta after presence: ${change.path}`,
			);
		if (change.before.present !== Object.hasOwn(change.before, "value"))
			throw new Error(
				`invalid transaction delta before value presence: ${change.path}`,
			);
		if (change.after.present !== Object.hasOwn(change.after, "value"))
			throw new Error(
				`invalid transaction delta after value presence: ${change.path}`,
			);
		seen.add(change.path);
	}
	for (const path of seen) {
		for (const other of seen) {
			if (path !== other && other.startsWith(`${path}/`))
				throw new Error(
					`overlapping transaction delta paths: ${path}, ${other}`,
				);
		}
	}
	for (const change of changes) {
		if (
			canonicalJsonStringify(presenceAt(document, change.path)) !==
			canonicalJsonStringify(change.before)
		)
			throw new Error(`transaction delta preimage mismatch: ${change.path}`);
	}
	const next = structuredClone(document) as unknown as Record<string, unknown>;
	for (const change of changes) {
		const parts = change.path
			.slice(1)
			.split("/")
			.map((part: string) => part.replace(/~1/g, "/").replace(/~0/g, "~"));
		const key = parts.pop();
		if (key === undefined) throw new Error("invalid transaction delta path");
		let parent: Record<string, unknown> = next;
		for (const part of parts) {
			const child = parent[part];
			if (!isSettingsObject(child))
				throw new Error(`transaction delta parent missing: ${change.path}`);
			parent = child;
		}
		if (change.after.present) parent[key] = structuredClone(change.after.value);
		else delete parent[key];
	}
	return next as unknown as ProjectDocument;
}

function validateTransactionDocumentOutcome(
	before: ProjectDocument,
	applied: ProjectDocument,
	output: ProjectDocument,
	allowMedia = false,
): void {
	// Native ProjectDocument serializes its default empty media list. An
	// omitted optional list remains omitted in the current Session document.
	if (
		!Object.hasOwn(before, "media") &&
		Array.isArray(output.media) &&
		output.media.length === 0
	) {
		const { media: _emptyDefault, ...rest } = output;
		output = rest;
	}
	if (canonicalJsonStringify(applied) !== canonicalJsonStringify(output)) {
		const roots = [
			...new Set([...Object.keys(applied), ...Object.keys(output)]),
		].filter(
			(key) =>
				canonicalJsonStringify(applied[key]) !==
				canonicalJsonStringify(output[key]),
		);
		throw new Error(
			`transaction executor document does not match its delta at ${roots.join(", ")}`,
		);
	}
	if (
		canonicalJsonStringify(before.providers) !==
			canonicalJsonStringify(output.providers) ||
		(!allowMedia &&
			canonicalJsonStringify(before.media) !==
				canonicalJsonStringify(output.media)) ||
		canonicalJsonStringify(before.revision) !==
			canonicalJsonStringify(output.revision)
	)
		throw new Error("transaction executor modified session-owned fields");
	if (allowMedia) {
		if (!Array.isArray(output.media))
			throw new Error("transaction media must be an array");
		const ids = new Set<string>();
		for (const ref of output.media) {
			if (
				!ref ||
				typeof ref.mediaId !== "string" ||
				!ref.mediaId ||
				ids.has(ref.mediaId) ||
				!Number.isInteger(ref.descriptorVersion) ||
				ref.descriptorVersion < 1 ||
				ref.descriptorVersion > 0xffffffff ||
				!isSettingsObject(ref.metadata) ||
				!isSettingsJson(ref)
			)
				throw new Error("transaction media reference is invalid");
			ids.add(ref.mediaId);
		}
	}
}

function patchFromDocumentDelta(delta: DocumentDelta): ProjectPatch {
	return {
		ops: delta.changes.map((change) =>
			change.after.present
				? {
						op: change.before.present ? "replace" : "add",
						path: change.path,
						value: structuredClone(change.after.value),
					}
				: { op: "remove", path: change.path },
		),
	};
}

function isPresentationOnlyDelta(delta: DocumentDelta): boolean {
	return delta.changes.every(
		({ path }) =>
			path === "/currentSceneId" || path === "/metadata/updatedAtMs",
	);
}

interface TimelineSettingsChange {
	readonly document: ProjectDocument;
	readonly before: TimelineProjectSettings;
	readonly after: TimelineProjectSettings;
	readonly ops: ProjectPatch["ops"];
}

/** Restore only render fields owned by this history unit. */
function historyProjectSettings(
	document: ProjectDocument,
	desired: TimelineProjectSettings,
	expected?: TimelineProjectSettings,
): TimelineProjectSettings {
	if (!Object.hasOwn(desired, "renderSettings")) return desired;
	const target = desired.renderSettings ?? null;
	const source = expected?.renderSettings ?? null;
	const current = document.renderSettings ?? null;
	if (target === null || source === null) {
		if (canonicalJsonStringify(current) !== canonicalJsonStringify(source))
			throw new Error("render settings changed outside timeline edit history");
		return desired;
	}
	if (current === null)
		throw new Error("render settings removed outside timeline edit history");
	const merged: Record<string, unknown> = { ...current };
	const targetFields = target as unknown as Record<string, unknown>;
	const sourceFields = source as unknown as Record<string, unknown>;
	for (const key of new Set([
		...Object.keys(targetFields),
		...Object.keys(sourceFields),
	])) {
		if (
			Object.hasOwn(targetFields, key) === Object.hasOwn(sourceFields, key) &&
			canonicalJsonStringify(targetFields[key] ?? null) ===
				canonicalJsonStringify(sourceFields[key] ?? null)
		)
			continue;
		if (Object.hasOwn(targetFields, key))
			merged[key] = structuredClone(targetFields[key]);
		else delete merged[key];
	}
	return {
		...desired,
		renderSettings: merged as unknown as NonNullable<
			ProjectDocument["renderSettings"]
		>,
	};
}

/** Validate the complete delta before producing a private document draft. */
function applyTimelineProjectSettings(
	document: ProjectDocument,
	input: unknown,
	allowRemoval: boolean,
): TimelineSettingsChange {
	if (
		!isSettingsObject(input) ||
		Object.keys(input).some(
			(key) =>
				![
					"frameRateNumerator",
					"frameRateDenominator",
					"durationMicroseconds",
					"renderSettings",
				].includes(key),
		)
	) {
		throw new Error(
			"projectSettings must contain only frame-rate, duration, and render settings",
		);
	}
	for (const key of ["frameRateNumerator", "frameRateDenominator"] as const) {
		if (Object.hasOwn(input, key) && !positiveU32(input[key]))
			throw new Error(`${key} must be a positive u32`);
	}
	if (
		Object.hasOwn(input, "durationMicroseconds") &&
		(typeof input.durationMicroseconds !== "number" ||
			!Number.isSafeInteger(input.durationMicroseconds) ||
			input.durationMicroseconds < 0)
	)
		throw new Error("durationMicroseconds must be a non-negative safe integer");
	if (Object.hasOwn(input, "renderSettings")) {
		const render = input.renderSettings;
		if (!(allowRemoval && render === null)) {
			if (
				!isSettingsObject(render) ||
				!isSettingsJson(render) ||
				!positiveU32(render.width) ||
				!positiveU32(render.height) ||
				!isSettingsObject(render.background) ||
				!isSettingsJson(render.background) ||
				(Object.hasOwn(render, "canvasSizeMode") &&
					render.canvasSizeMode !== "preset" &&
					render.canvasSizeMode !== "custom") ||
				(Object.hasOwn(render, "extensions") &&
					!isSettingsObject(render.extensions))
			)
				throw new Error("invalid renderSettings");
			for (const key of [
				"originalCanvasSize",
				"lastCustomCanvasSize",
			] as const) {
				if (!Object.hasOwn(render, key) || render[key] === null) continue;
				const size = render[key];
				if (
					!isSettingsObject(size) ||
					!positiveU32(size.width) ||
					!positiveU32(size.height)
				)
					throw new Error(`invalid ${key}`);
			}
		}
	}
	const before: Record<string, unknown> = {};
	const after: Record<string, unknown> = {};
	const ops: Array<ProjectPatch["ops"][number]> = [];
	let next = document;
	for (const key of [
		"frameRateNumerator",
		"frameRateDenominator",
		"durationMicroseconds",
		"renderSettings",
	] as const) {
		if (!Object.hasOwn(input, key)) continue;
		const previous =
			key === "renderSettings"
				? (document.renderSettings ?? null)
				: document.timeline[key];
		const value = input[key];
		if (canonicalJsonStringify(previous) === canonicalJsonStringify(value))
			continue;
		before[key] = structuredClone(previous);
		after[key] = structuredClone(value);
		if (key === "renderSettings") {
			if (value === null) {
				const { renderSettings: _removed, ...rest } = next;
				next = rest;
				ops.push({ op: "remove", path: "/renderSettings" });
			} else {
				next = {
					...next,
					renderSettings: structuredClone(
						value,
					) as ProjectDocument["renderSettings"],
				};
				ops.push({
					op: previous === null ? "add" : "replace",
					path: "/renderSettings",
					value: structuredClone(value),
				});
			}
		} else {
			next = {
				...next,
				timeline: { ...next.timeline, [key]: value as number },
			};
			ops.push({ op: "replace", path: `/timeline/${key}`, value });
		}
	}
	return {
		document: next,
		before: before as TimelineProjectSettings,
		after: after as TimelineProjectSettings,
		ops,
	};
}

function isSettingsObject(value: unknown): value is Record<string, unknown> {
	return (
		typeof value === "object" &&
		value !== null &&
		!Array.isArray(value) &&
		(Object.getPrototypeOf(value) === Object.prototype ||
			Object.getPrototypeOf(value) === null)
	);
}

function positiveU32(value: unknown): value is number {
	return (
		typeof value === "number" &&
		Number.isInteger(value) &&
		value > 0 &&
		value <= 0xffff_ffff
	);
}

function isSettingsJson(value: unknown): boolean {
	if (value === null || typeof value === "string" || typeof value === "boolean")
		return true;
	if (typeof value === "number") return Number.isFinite(value);
	if (Array.isArray(value)) return value.every(isSettingsJson);
	return isSettingsObject(value) && Object.values(value).every(isSettingsJson);
}

async function handleOpen(
	ctx: CommandContext,
): Promise<{ document: ProjectDocument; patch: ProjectPatch }> {
	return { document: ctx.document, patch: { ops: [] } };
}

async function handleClose(
	ctx: CommandContext,
): Promise<{ document: ProjectDocument; patch: ProjectPatch }> {
	return { document: ctx.document, patch: { ops: [] } };
}

async function handleImportMedia(ctx: CommandContext) {
	const payload = requireObject(ctx.command.payload);
	const mediaId = requireString(payload.mediaId, "payload.mediaId");
	if ((ctx.document.media ?? []).some((entry) => entry.mediaId === mediaId)) {
		throw new Error(`media "${mediaId}" already exists`);
	}
	const media = {
		mediaId,
		descriptorVersion: requireNumber(
			payload.descriptorVersion,
			"payload.descriptorVersion",
		),
		metadata: requireObject(payload.metadata ?? {}),
	};
	const nextMedia = [...(ctx.document.media ?? []), media];
	const document = await applyOptionalTimelineSettings({
		payload,
		document: { ...ctx.document, media: nextMedia },
	});
	return {
		document: document.document,
		patch: {
			ops: [
				{
					op: "add" as const,
					path: `/media/${nextMedia.length - 1}`,
					value: media,
				},
				...document.patch.ops,
			],
		},
	};
}

async function handleRemoveMedia(ctx: CommandContext) {
	const payload = requireObject(ctx.command.payload);
	const mediaId = requireString(payload.mediaId, "payload.mediaId");
	const currentMedia = ctx.document.media ?? [];
	const index = currentMedia.findIndex((entry) => entry.mediaId === mediaId);
	if (index < 0) throw new Error(`media "${mediaId}" not found`);
	const media = currentMedia.filter((_, candidate) => candidate !== index);
	const scenes =
		payload.scenes === undefined
			? ctx.document.scenes
			: (() => {
					if (!Array.isArray(payload.scenes)) {
						throw new Error("payload.scenes must be an array");
					}
					return payload.scenes.map((value) => {
						const entry = requireObject(value);
						const nested = entry.payload;
						return sceneFromPayload(
							nested && typeof nested === "object" && !Array.isArray(nested)
								? (nested as Readonly<Record<string, unknown>>)
								: entry,
						);
					});
				})();
	const nextDocument = { ...ctx.document, media, scenes };
	return {
		document: nextDocument,
		patch: {
			ops: [
				{ op: "remove" as const, path: `/media/${index}` },
				...(payload.scenes === undefined
					? []
					: [{ op: "replace" as const, path: "/scenes", value: scenes }]),
			],
		},
	};
}

async function handleSetProviders(ctx: CommandContext) {
	const selections = requireObject(ctx.command.payload.providers);
	if (Object.keys(selections).length === 0)
		throw new Error("provider set must not be empty");
	let document = ctx.document;
	const ops: ProjectPatch["ops"][number][] = [];
	for (const capability of Object.keys(selections).sort()) {
		const selection = requireObject(selections[capability]);
		const next = await handleSetProvider({
			...ctx,
			document,
			command: { ...ctx.command, payload: { ...selection, capability } },
		});
		document = next.document;
		ops.push(...next.patch.ops);
	}
	return { document, patch: { ops } };
}

async function handleSetProvider(ctx: CommandContext) {
	const payload = requireObject(ctx.command.payload);
	const capability = requireString(payload.capability, "payload.capability");
	// The command payload keeps the caller's raw id for revision hashing and
	// idempotency; the resulting selection and patch carry the canonical id.
	const providerId = normalizeProviderId(
		requireString(payload.providerId, "payload.providerId"),
	);
	const capabilityVersion = requireString(
		payload.capabilityVersion ?? "v1",
		"payload.capabilityVersion",
	);
	const previous = ctx.document.providers[capability];
	const selection: ProviderSelection = {
		...(previous?.providerId === providerId &&
		previous.capabilityVersion === capabilityVersion
			? previous
			: {}),
		providerId,
		capabilityVersion,
		config:
			payload.config === undefined ? undefined : requireObject(payload.config),
	};
	const nextProviders: ProviderSet = {
		...ctx.document.providers,
		[capability]: selection,
	};
	return {
		document: { ...ctx.document, providers: nextProviders },
		patch: {
			ops: [
				{
					op: (capability in ctx.document.providers ? "replace" : "add") as
						| "replace"
						| "add",
					path: `/providers/${escapePointer(capability)}`,
					value: selection,
				},
			],
		},
	};
}

async function handleClearProvider(ctx: CommandContext) {
	const payload = requireObject(ctx.command.payload);
	const capability = requireString(payload.capability, "payload.capability");
	if (!(capability in ctx.document.providers)) {
		throw new Error(`no provider selection for "${capability}"`);
	}
	const { [capability]: _dropped, ...rest } = ctx.document.providers;
	return {
		document: { ...ctx.document, providers: rest },
		patch: {
			ops: [
				{
					op: "remove" as const,
					path: `/providers/${escapePointer(capability)}`,
				},
			],
		},
	};
}

async function handleUpsertScene(ctx: CommandContext) {
	const scene = sceneFromPayload(requireObject(ctx.command.payload));
	const sceneId = scene.sceneId;
	const existingIndex = ctx.document.scenes.findIndex(
		(s) => s.sceneId === sceneId,
	);
	if (existingIndex >= 0) {
		const nextScenes = ctx.document.scenes.map((s, i) =>
			i === existingIndex ? { ...s, ...scene } : s,
		);
		return {
			document: { ...ctx.document, scenes: nextScenes },
			patch: {
				ops: [
					{
						op: "replace" as const,
						path: `/scenes/${existingIndex}`,
						value: nextScenes[existingIndex],
					},
				],
			},
		};
	}
	const nextScenes = [...ctx.document.scenes, scene];
	return {
		document: { ...ctx.document, scenes: nextScenes },
		patch: {
			ops: [
				{
					op: "add" as const,
					path: `/scenes/${nextScenes.length - 1}`,
					value: scene,
				},
			],
		},
	};
}

async function handleCommitTimeline(ctx: CommandContext) {
	const payload = requireObject(ctx.command.payload);
	if (!Array.isArray(payload.scenes) || payload.scenes.length === 0) {
		throw new Error("payload.scenes must be a non-empty array");
	}
	const scenes = payload.scenes.map((value) => {
		const entry = requireObject(value);
		const nested = entry.payload;
		return sceneFromPayload(
			nested && typeof nested === "object" && !Array.isArray(nested)
				? (nested as Readonly<Record<string, unknown>>)
				: entry,
		);
	});
	const sceneIds = scenes.map((scene) => scene.sceneId);
	if (new Set(sceneIds).size !== sceneIds.length) {
		throw new Error("payload.scenes contains duplicate scene ids");
	}
	const nextScenes = [...ctx.document.scenes];
	const ops: Array<ProjectPatch["ops"][number]> = [];
	for (const scene of scenes) {
		const index = nextScenes.findIndex(
			(candidate) => candidate.sceneId === scene.sceneId,
		);
		if (index === -1) {
			nextScenes.push(scene);
			ops.push({
				op: "add",
				path: `/scenes/${nextScenes.length - 1}`,
				value: scene,
			});
		} else {
			nextScenes[index] = { ...nextScenes[index], ...scene };
			ops.push({
				op: "replace",
				path: `/scenes/${index}`,
				value: nextScenes[index],
			});
		}
	}
	let document: ProjectDocument = { ...ctx.document, scenes: nextScenes };
	if (hasSettingsPayload(payload)) {
		const settings = await handleUpdateSettings({ ...ctx, document });
		document = settings.document;
		ops.push(...settings.patch.ops);
	}
	if (payload.durationMicroseconds !== undefined) {
		const duration = requireNumber(
			payload.durationMicroseconds,
			"payload.durationMicroseconds",
		);
		if (!Number.isSafeInteger(duration) || duration < 0)
			throw new Error(
				"durationMicroseconds must be non-negative integer microseconds",
			);
		document = {
			...document,
			timeline: { ...document.timeline, durationMicroseconds: duration },
		};
		ops.push({
			op: "replace",
			path: "/timeline/durationMicroseconds",
			value: duration,
		});
	}
	return { document, patch: { ops } };
}

function sceneFromPayload(
	payload: Readonly<Record<string, unknown>>,
): ProjectSceneRef {
	return {
		sceneId: requireString(payload.sceneId, "payload.sceneId"),
		ownerFeatureId: requireString(
			payload.ownerFeatureId,
			"payload.ownerFeatureId",
		),
		payloadSchemaVersion: requireNumber(
			payload.payloadSchemaVersion,
			"payload.payloadSchemaVersion",
		),
		payloadHash: requireString(payload.payloadHash, "payload.payloadHash"),
		payload: requireObject(payload.scenePayload ?? {}),
	};
}

function hasSettingsPayload(
	payload: Readonly<Record<string, unknown>>,
): boolean {
	return [
		"frameRateNumerator",
		"frameRateDenominator",
		"width",
		"height",
		"background",
		"canvasSizeMode",
		"lastCustomCanvasSize",
		"originalCanvasSize",
		"extensions",
	].some((key) => payload[key] !== undefined);
}

async function handleUpdateSettings(ctx: CommandContext) {
	const payload = requireObject(ctx.command.payload);
	if (ctx.command.kind === "project.update-settings") {
		for (const key of Object.keys(payload)) {
			if (
				![
					"frameRateNumerator",
					"frameRateDenominator",
					"width",
					"height",
					"background",
					"canvasSizeMode",
					"lastCustomCanvasSize",
					"originalCanvasSize",
					"extensions",
				].includes(key)
			)
				throw new Error(`unknown setting "${key}"`);
		}
	}
	const timeline = {
		...ctx.document.timeline,
		frameRateNumerator:
			payload.frameRateNumerator === undefined
				? ctx.document.timeline.frameRateNumerator
				: requirePositiveU32(
						payload.frameRateNumerator,
						"payload.frameRateNumerator",
					),
		frameRateDenominator:
			payload.frameRateDenominator === undefined
				? ctx.document.timeline.frameRateDenominator
				: requirePositiveU32(
						payload.frameRateDenominator,
						"payload.frameRateDenominator",
					),
	};
	const previousRenderSettings = ctx.document.renderSettings;
	const renderSettings = {
		...previousRenderSettings,
		width:
			payload.width === undefined
				? (previousRenderSettings?.width ?? 1920)
				: requirePositiveU32(payload.width, "payload.width"),
		height:
			payload.height === undefined
				? (previousRenderSettings?.height ?? 1080)
				: requirePositiveU32(payload.height, "payload.height"),
		background:
			payload.background === undefined
				? (previousRenderSettings?.background ?? {
						type: "color",
						color: "#000000",
					})
				: requireObject(payload.background),
		...(Object.hasOwn(payload, "canvasSizeMode")
			? { canvasSizeMode: payload.canvasSizeMode }
			: {}),
		...(Object.hasOwn(payload, "lastCustomCanvasSize")
			? { lastCustomCanvasSize: payload.lastCustomCanvasSize }
			: {}),
		...(Object.hasOwn(payload, "originalCanvasSize")
			? { originalCanvasSize: payload.originalCanvasSize }
			: {}),
		...(Object.hasOwn(payload, "extensions")
			? { extensions: payload.extensions }
			: {}),
	};
	applyTimelineProjectSettings(ctx.document, { renderSettings }, false);
	return {
		document: {
			...ctx.document,
			timeline,
			renderSettings: renderSettings as NonNullable<
				ProjectDocument["renderSettings"]
			>,
		},
		patch: {
			ops: [
				{ op: "replace" as const, path: "/timeline", value: timeline },
				{
					op: (previousRenderSettings ? "replace" : "add") as "replace" | "add",
					path: "/renderSettings",
					value: renderSettings,
				},
			],
		},
	};
}

async function handleReorderScenes(ctx: CommandContext) {
	const payload = requireObject(ctx.command.payload);
	if (!Array.isArray(payload.sceneIds)) {
		throw new Error("payload.sceneIds must be an array");
	}
	const sceneIds = payload.sceneIds.map((id, index) =>
		requireString(id, `payload.sceneIds[${index}]`),
	);
	if (sceneIds.length !== ctx.document.scenes.length) {
		throw new Error("payload.sceneIds must contain every scene exactly once");
	}
	if (new Set(sceneIds).size !== sceneIds.length) {
		throw new Error("payload.sceneIds contains duplicates");
	}
	const scenesById = new Map(
		ctx.document.scenes.map((scene) => [scene.sceneId, scene]),
	);
	const scenes = sceneIds.map((sceneId, order) => {
		const scene = scenesById.get(sceneId);
		if (!scene) throw new Error(`scene "${sceneId}" not found`);
		return {
			...scene,
			payload: { ...scene.payload, order },
		};
	});
	return {
		document: { ...ctx.document, scenes },
		patch: {
			ops: [{ op: "replace" as const, path: "/scenes", value: scenes }],
		},
	};
}

async function handleSetCurrentScene(ctx: CommandContext) {
	const payload = requireObject(ctx.command.payload);
	const sceneId = requireString(payload.sceneId, "payload.sceneId");
	if (!ctx.document.scenes.some((scene) => scene.sceneId === sceneId)) {
		throw new Error(`scene "${sceneId}" not found`);
	}
	const hadCurrentScene = ctx.document.currentSceneId !== undefined;
	return {
		document: { ...ctx.document, currentSceneId: sceneId },
		patch: {
			ops: [
				{
					op: (hadCurrentScene ? "replace" : "add") as "replace" | "add",
					path: "/currentSceneId",
					value: sceneId,
				},
			],
		},
	};
}

async function handleRemoveScene(ctx: CommandContext) {
	const payload = requireObject(ctx.command.payload);
	const sceneId = requireString(payload.sceneId, "payload.sceneId");
	const index = ctx.document.scenes.findIndex(
		(scene) => scene.sceneId === sceneId,
	);
	if (index < 0) throw new Error(`scene "${sceneId}" not found`);
	const scenes = ctx.document.scenes.filter(
		(_, candidate) => candidate !== index,
	);
	return {
		document: { ...ctx.document, scenes },
		patch: { ops: [{ op: "remove" as const, path: `/scenes/${index}` }] },
	};
}

async function handleUpdateMetadata(ctx: CommandContext) {
	const payload = requireObject(ctx.command.payload);
	const nextMetadata = {
		...ctx.document.metadata,
		...payload,
	};
	return {
		document: { ...ctx.document, metadata: nextMetadata },
		patch: {
			ops: [{ op: "replace" as const, path: "/metadata", value: nextMetadata }],
		},
	};
}

async function handleMigrateSchema(ctx: CommandContext) {
	const payload = requireObject(ctx.command.payload);
	const target = requireNumber(
		payload.targetSchemaVersion,
		"payload.targetSchemaVersion",
	);
	if (target < ctx.document.schemaVersion) {
		throw new Error("cannot migrate to a lower schema version");
	}
	return {
		document: { ...ctx.document, schemaVersion: target },
		patch: {
			ops: [{ op: "replace" as const, path: "/schemaVersion", value: target }],
		},
	};
}

function mergeUserProviders(
	document: ProjectDocument,
	userProviders: ProviderSet,
): ProjectDocument {
	const providers: Record<string, ProviderSelection> = {
		...document.providers,
	};
	for (const [capability, selection] of Object.entries(userProviders)) {
		if (!(capability in providers)) providers[capability] = selection;
	}
	return { ...document, providers };
}

function requireObject(value: unknown): Readonly<Record<string, unknown>> {
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		throw new Error("payload must be an object");
	}
	return value as Readonly<Record<string, unknown>>;
}

function requireString(value: unknown, name: string): string {
	if (typeof value !== "string" || value.length === 0) {
		throw new Error(`${name} must be a non-empty string`);
	}
	return value;
}

function requireNumber(value: unknown, name: string): number {
	if (typeof value !== "number" || !Number.isFinite(value)) {
		throw new Error(`${name} must be a finite number`);
	}
	return value;
}

function requirePositiveU32(value: unknown, name: string): number {
	if (
		typeof value !== "number" ||
		!Number.isInteger(value) ||
		value <= 0 ||
		value > 0xffffffff
	) {
		throw new Error(`${name} must be a positive u32 integer`);
	}
	return value;
}

function escapePointer(segment: string): string {
	return segment.replace(/~/g, "~0").replace(/\//g, "~1");
}

/** Native `transaction_error` parity: detail carries reason/index only. */
function transactionFailure(
	command: ProjectCommand,
	message: string,
	detail: Record<string, string | number | undefined> = {},
): ProjectCommandResult {
	const context = Object.fromEntries(
		Object.entries(detail).filter(([, value]) => value !== undefined),
	);
	return {
		status: "failed",
		commandId: command.commandId,
		error: {
			code: "project-command-rejected",
			message,
			...(Object.keys(context).length === 0 ? {} : { detail: context }),
		},
	};
}

const GROUP_OPEN_ERROR =
	"document transactions cannot execute inside a scene edit group";

function failure(
	command: ProjectCommand,
	code: EngineErrorCode,
	extra: Record<string, string | number | boolean>,
): ProjectCommandResult {
	return {
		status: "failed",
		commandId: command.commandId,
		error: makeError(code, extra.cause?.toString() ?? code, extra),
	};
}

function makeError(
	code: EngineErrorCode,
	message: string,
	detail: Record<string, string | number | boolean | undefined>,
): EngineError {
	const filtered: Record<string, string | number | boolean> = {};
	for (const [key, value] of Object.entries(detail)) {
		if (value !== undefined) filtered[key] = value;
	}
	return { code, message, detail: filtered };
}

async function sha256Hex(input: string): Promise<string> {
	const subtle = globalThis.crypto?.subtle;
	if (subtle) {
		const bytes = new TextEncoder().encode(input);
		const digest = await subtle.digest("SHA-256", bytes);
		return Array.from(new Uint8Array(digest), (b) =>
			b.toString(16).padStart(2, "0"),
		).join("");
	}
	// Deterministic fallback (djb2 → 64-hex expansion) so nodes without
	// SubtleCrypto still produce a schema-legal hash string. Adapters
	// that need cryptographic strength MUST supply their own hashFactory.
	let hash = BigInt(5381);
	for (const codeUnit of input) {
		hash =
			((hash << BigInt(5)) + hash + BigInt(codeUnit.charCodeAt(0))) &
			BigInt("0xffffffffffffffff");
	}
	return hash.toString(16).padStart(16, "0").repeat(4);
}

function createFailedExportJob(
	request: ExportJobRequest,
	error: EngineError,
): ExportJob {
	const update: ExportProgressUpdate = {
		jobId: request.jobId,
		status: "failed",
		completedMicroseconds: 0,
		totalMicroseconds: Math.max(
			0,
			request.endMicroseconds - request.startMicroseconds,
		),
		error,
	};
	const result: ExportResult = {
		jobId: request.jobId,
		status: "failed",
		error,
	};
	return {
		jobId: request.jobId,
		status: "failed",
		async cancel() {},
		progress(listener) {
			listener(update);
			return { unsubscribe() {} };
		},
		async result() {
			return result;
		},
	};
}

function deepFreeze<T>(value: T): T {
	if (value && typeof value === "object" && !Object.isFrozen(value)) {
		Object.freeze(value);
		for (const child of Object.values(value)) deepFreeze(child);
	}
	return value;
}

async function applyOptionalTimelineSettings({
	payload,
	document,
}: {
	payload: Readonly<Record<string, unknown>>;
	document: ProjectDocument;
}): Promise<{ document: ProjectDocument; patch: ProjectPatch }> {
	if (!hasSettingsPayload(payload)) return { document, patch: { ops: [] } };
	return handleUpdateSettings({
		document,
		command: { payload },
	} as CommandContext);
}
