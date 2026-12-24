import { PlaybackManager } from "./managers/playback-manager";
import { TimelineManager } from "./managers/timeline-manager";
import { ScenesManager } from "./managers/scenes-manager";
import { ProjectManager } from "./managers/project-manager";
import { MediaManager } from "./managers/media-manager";
import { RendererManager } from "./managers/renderer-manager";
import { CommandManager } from "./managers/commands";
import { SaveManager } from "./managers/save-manager";
import { AudioManager } from "./managers/audio-manager";
import { SelectionManager } from "./managers/selection-manager";
import { ClipboardManager } from "./managers/clipboard-manager";
import { DiagnosticsManager } from "./managers/diagnostics-manager";
import { AIManager } from "./managers/ai-manager";
import { TemplateManager } from "./managers/template-manager";
import { videoCache } from "@/services/video-cache/service";
import { collectSceneVideoInstances } from "@/services/renderer/scene-video-instances";
import type { MediaSource } from "@rimecut/api";
import type { HeadlessSession } from "@rimecut/api/headless";
import { createHeadlessProjectAdapter } from "./managers/headless-project-adapter";
import { codecPreferenceProviderLocks } from "@/lib/project/provider-migration";
import { detachPreviewSurface } from "@/services/renderer/preview-surface-lifecycle";
import { featureRegistry } from "@/lib/plugins/registry";
import { getCurrentPlatform } from "@/lib/plugins/platform";
import { bindThumbnailWorkerSession } from "@/services/thumbnail-cache/worker-client";
import { startupTimer } from "@/lib/plugins/startup-timing";
import { reportProjectLoadingProgress } from "@/lib/project/loading-progress";

export class EditorCore {
	private headlessSession: HeadlessSession | null = null;
	private providerSubscription: (() => void) | null = null;
	private static instance: EditorCore | null = null;
	private registriesPromise: Promise<void> | null = null;
	public readonly timeline: TimelineManager;
	public readonly command: CommandManager;
	public readonly playback: PlaybackManager;
	public readonly scenes: ScenesManager;
	public readonly project: ProjectManager;
	public readonly media: MediaManager;
	public readonly renderer: RendererManager;
	public readonly save: SaveManager;
	public readonly audio: AudioManager;
	public readonly selection: SelectionManager;
	public readonly clipboard: ClipboardManager;
	public readonly diagnostics: DiagnosticsManager;
	public readonly ai: AIManager;
	public readonly templates: TemplateManager;

	private constructor() {
		this.command = new CommandManager(this);
		this.timeline = new TimelineManager(this);
		this.playback = new PlaybackManager(this);
		this.scenes = new ScenesManager(this);
		this.project = new ProjectManager(this);
		this.media = new MediaManager(this);
		this.renderer = new RendererManager(this);
		this.save = new SaveManager(this);
		this.audio = new AudioManager(this);
		this.selection = new SelectionManager(this);
		this.clipboard = new ClipboardManager(this);
		this.diagnostics = new DiagnosticsManager(this);
		this.ai = new AIManager(this);
		this.templates = new TemplateManager(this);
		this.playback.bindTimelineScope();
		this.playback.subscribe(() => {
			if (!this.playback.getIsPlaying()) this.project.flushTimelineViewState();
		});
		this.save.start();
		this.attachVideoCache();
	}

	/**
	 * Give the video cache a live view of "which mediaAssets are placed on
	 * the active timeline". Rust owns the authored occurrence inventory
	 * (including template overrides and `__main_media__`); this collector only
	 * maps each `mediaId` to the real asset source. Only these ids ever get a
	 * pipeline. When the set shrinks (element deleted, scene switched, project
	 * closed) the cache disposes the corresponding pipelines; no manual
	 * clearAll needed.
	 */
	private attachVideoCache(): void {
		const collectVideos = (): Array<{
			mediaId: string;
			source: MediaSource;
			instanceKey: string;
		}> => {
			const scene = this.scenes.getActiveSceneOrNull();
			if (!scene) return [];
			const assetsById = new Map<string, MediaSource>();
			for (const asset of this.media.getAssets()) {
				if (asset.type === "video") assetsById.set(asset.id, asset.source);
			}
			const targets: Array<{
				mediaId: string;
				source: MediaSource;
				instanceKey: string;
			}> = [];
			for (const { mediaId, instanceKey } of collectSceneVideoInstances(
				scene,
			)) {
				const source = assetsById.get(mediaId);
				if (!source) continue;
				targets.push({ mediaId, source, instanceKey });
			}
			return targets;
		};

		videoCache.attach({
			getTimelineVideos: collectVideos,
			getWebSdrColorSpace: (mediaId) =>
				this.media.getAssets().find((asset) => asset.id === mediaId)
					?.decodeStrategy?.webSdrColorSpace,
			subscribe: (cb) => {
				const unsubs = [
					this.timeline.subscribe(cb),
					this.scenes.subscribe(cb),
					this.media.subscribe(cb),
				];
				return () => {
					for (const u of unsubs) u();
				};
			},
		});
	}

	ensureOptionalPlugins(): Promise<void> {
		return import("@/lib/plugins/loader").then(({ ensureOptionalPlugins }) =>
			ensureOptionalPlugins(),
		);
	}

	ensureAllPlugins(): Promise<void> {
		return import("@/lib/plugins/loader").then(({ ensureAllPlugins }) =>
			ensureAllPlugins(),
		);
	}

	ensureRegistries(emptyProject = false): Promise<void> {
		if (!this.registriesPromise) {
			this.registriesPromise = this.initializeRegistries(emptyProject).catch(
				(error) => {
					this.registriesPromise = null;
					throw error;
				},
			);
		}
		return this.registriesPromise;
	}

	private async initializeRegistries(emptyProject: boolean): Promise<void> {
		console.log("[core] ensureRegistries started");
		const [
			{ registerDefaultEffects },
			{ registerDefaultMasks },
			{ registerDefaultTransitions },
			{ registerTranscriptionDiagnostics },
			{ getAllBuiltinTemplates },
			{ loadBuiltinTemplates },
			{ loadPlugins, setPluginDerivedPublisher },
			{ applyPluginParams },
		] = await Promise.all([
			import("@/lib/effects"),
			import("@/lib/masks"),
			import("@/lib/transitions"),
			import("@/lib/transcription/diagnostics"),
			import("@/lib/templates/definitions"),
			import("@/lib/templates/builtin-loader"),
			import("@/lib/plugins/loader"),
			import("@/lib/plugins/param-integration"),
		]);
		console.log("[core] All dynamic imports completed");
		registerDefaultEffects();
		registerDefaultMasks();
		registerDefaultTransitions();
		registerTranscriptionDiagnostics({ diagnostics: this.diagnostics });

		console.log("[core] Calling loadPlugins()");
		const [, jsonTemplates] = await Promise.all([
			(async () => {
				await startupTimer.measure("registries.plugins", () =>
					loadPlugins(emptyProject),
				);
				setPluginDerivedPublisher(applyPluginParams);
				applyPluginParams();
				console.log("[core] loadPlugins() finished");
			})(),
			startupTimer.measure(
				"registries.builtin-templates",
				loadBuiltinTemplates,
			),
			startupTimer.measure("registries.user-templates", () =>
				this.templates.loadUserTemplatesFromDB(),
			),
		]);

		reportProjectLoadingProgress("Registering templates...");
		if (jsonTemplates.length > 0) {
			this.templates.registerBuiltinTemplates(jsonTemplates);
		} else {
			this.templates.registerBuiltinTemplates(getAllBuiltinTemplates());
		}
		console.log("[core] ensureRegistries finished");
	}

	static getInstance(): EditorCore {
		if (!EditorCore.instance) {
			EditorCore.instance = new EditorCore();
			if (
				typeof window !== "undefined" &&
				(process.env.NODE_ENV !== "production" ||
					Boolean(
						(window as unknown as Record<string, unknown>)
							.__RIMECUT_E2E_WEBDRIVER__ ||
							(window as unknown as Record<string, unknown>).__RIMECUT_E2E__,
					))
			) {
				interface WindowWithEditor {
					__rimecutEditor?: EditorCore;
				}
				const windowScope = window as unknown as WindowWithEditor;
				windowScope.__rimecutEditor = EditorCore.instance;
			}
		}
		return EditorCore.instance;
	}

	bindHeadlessSession(session: HeadlessSession | null): void {
		this.providerSubscription?.();
		this.providerSubscription = null;
		this.headlessSession = session;
		if (session) {
			let generation = 0;
			const subscription = session.subscribe((event) => {
				if (event.type !== "provider-changed") return;
				const current = ++generation;
				void session
					.snapshot()
					.then(async (document) => {
						const providerId =
							document.providers["runtime.media.codec/v1"]?.providerId;
						const isCurrent = () =>
							this.headlessSession === session &&
							generation === current &&
							document.revision.counter === session.describe().revision.counter;
						if (providerId && isCurrent())
							await featureRegistry.confirmSessionCodecProvider(
								providerId,
								isCurrent,
							);
					})
					.catch((error) =>
						console.error("[core] Session provider projection failed", error),
					);
			});
			this.providerSubscription = () => {
				generation++;
				subscription.unsubscribe();
			};
		}
		bindThumbnailWorkerSession(session);
		const adapter = session ? createHeadlessProjectAdapter(session) : null;
		this.project.attachHeadlessSession(adapter);
		this.scenes.attachHeadlessSession(adapter);
		this.media.attachHeadlessSession(adapter);
		// Project codec backend selection onto the session's provider locks
		// (#16 H1): one selection authority — the router snapshot stays a
		// read view, the document lock drives execution.
		featureRegistry.setProviderLockSink(
			adapter
				? async ({ preference }) => {
						// Main-thread preview owns `"native"` decode. Detach any attached
						// Worker `"preview"` surface before flipping the Worker session's
						// codec provider so `project-patched` cannot spawn a duplicate
						// Worker `NativeProducer` and readback ring during the switch.
						if (
							preference === "native" &&
							session &&
							typeof session.detachSurface === "function"
						) {
							this.renderer.previewSurface.release(session);
							await detachPreviewSurface(session);
						}
						const locks = codecPreferenceProviderLocks(
							preference,
							getCurrentPlatform(),
						);
						const result = await adapter.setProviders(locks);
						if (result.status === "failed") throw result.error;
					}
				: null,
		);
		if (adapter)
			void featureRegistry
				.projectCurrentCodecSelection()
				.catch((error) =>
					console.error("[core] provider selection failed", error),
				);
	}

	getHeadlessSession(): HeadlessSession | null {
		return this.headlessSession;
	}

	static reset(): void {
		EditorCore.instance?.providerSubscription?.();
		bindThumbnailWorkerSession(null);
		EditorCore.instance = null;
	}
}
