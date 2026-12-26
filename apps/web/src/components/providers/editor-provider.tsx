"use client";

import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useRouter } from "next/navigation";
import { Loader2 } from "lucide-react";
import { EditorCore } from "@/core";
import { useEditor } from "@/hooks/use-editor";
import { useKeybindingsListener } from "@/hooks/use-keybindings";
import { useKeybindingsStore } from "@/stores/keybindings-store";
import { useTimelineStore } from "@/stores/timeline-store";
import { usePreferencesStore } from "@/stores/preferences-store";
import { useEditorActions } from "@/hooks/actions/use-editor-actions";
import { loadFontAtlas } from "@/lib/fonts/google-fonts";
import {
	initializeGpuRenderer,
	isGpuAvailable,
	subscribeGpuAvailability,
} from "@/services/renderer/gpu-renderer";
import { getCurrentPlatform } from "@/lib/plugins/platform";
import { startRafSampler } from "@/lib/status-bar/raf-sampler";
import {
	createRuntimeEngine,
	type RuntimeEngineLease,
} from "@/lib/headless/runtime-engine";
import { acquireRuntimeSession } from "@/lib/headless/runtime-session-acquisition";
import type {
	HeadlessSession,
	MediaSourceDescriptor,
} from "@rimecut/api/headless";
import { projectToHeadlessDocument } from "@/lib/headless/project-document-adapter";
import { mediaAssetToDescriptor } from "@/lib/headless/media-source-adapter";
import { mediaInputSourceAdapter } from "@/lib/media/input-source";
import { startupTimer } from "@/lib/plugins/startup-timing";
import { ensureOptionalPlugins } from "@/lib/plugins/loader";
import { storageService } from "@/services/storage/service";
import { featureRegistry } from "@/lib/plugins/registry";
import { projectDecodePreferenceForMedia } from "@/lib/codecs/project-codec-policy";
import { probeVideoCodec } from "@/lib/media/mediabunny";
import { PanoramaSphereProvider } from "@/components/editor/panels/preview/panorama-sphere-context";
import { useT } from "@/lib/i18n";
import {
	formatLoadingItemLabel,
	getLatestProjectLoadingProgress,
	mapWithConcurrency,
	reportProjectLoadingProgress,
	resetProjectLoadingProgress,
	subscribeProjectLoadingProgress,
} from "@/lib/project/loading-progress";

interface EditorProviderProps {
	projectId: string;
	children: React.ReactNode;
}

/**
 * A worker reject crosses the realm boundary as a plain `{ code, message }`
 * object (or a string from a Tauri command), so `instanceof Error` alone
 * reduced every such failure to "Failed to load project" with no cause.
 */
function describeProjectLoadError(
	error: unknown,
	t: (key: string, values?: Record<string, unknown>) => string,
): string {
	if (error instanceof Error) return error.message;
	if (typeof error === "string" && error.length > 0) return error;
	if (error && typeof error === "object") {
		const record = error as { code?: unknown; message?: unknown };
		const detail = [record.code, record.message].filter(
			(part): part is string => typeof part === "string" && part.length > 0,
		);
		if (detail.length > 0)
			return t("loading.load_failed_detail", { detail: detail.join(": ") });
	}
	return t("loading.load_failed");
}

export function EditorProvider({ projectId, children }: EditorProviderProps) {
	const [activeProject, isExiting] = useEditor((e) => [
		e.project.getActiveOrNull(),
		e.project.getIsExiting(),
	]);
	const t = useT("editor");
	const tRef = useRef(t);
	tRef.current = t;
	const router = useRouter();
	const [isLoading, setIsLoading] = useState(true);
	const loadingDetail = useSyncExternalStore(
		subscribeProjectLoadingProgress,
		getLatestProjectLoadingProgress,
		() => null,
	);
	const [error, setError] = useState<string | null>(null);
	const { setLoadingProject } = useKeybindingsStore();
	const headlessLeaseRef = useRef<RuntimeEngineLease | null>(null);
	const headlessSessionRef = useRef<HeadlessSession | null>(null);
	useEffect(() => {
		setLoadingProject(isLoading);
	}, [isLoading, setLoadingProject]);

	useEffect(() => {
		startRafSampler();
	}, []);

	useEffect(() => {
		let cancelled = false;
		resetProjectLoadingProgress();
		const editor = EditorCore.getInstance();
		const unsubscribeGpuAvailability = subscribeGpuAvailability(() => {
			if (getCurrentPlatform() !== "android") {
				editor.renderer.setDegraded(false);
				editor.renderer.invalidate();
			}
		});

		const loadProject = async () => {
			try {
				setIsLoading(true);
				setError(null);
				reportProjectLoadingProgress(
					"Initializing GPU and project preflight...",
				);
				const gpuPromise = startupTimer.measure(
					"editor.gpu",
					initializeGpuRenderer,
				);
				const emptyProject = await startupTimer.measure(
					"project.preflight",
					() => storageService.canDeferEmptyProjectPlugins(projectId),
				);
				if (cancelled) return;
				await startupTimer.measure("editor.registries", () =>
					editor.ensureRegistries(emptyProject),
				);
				if (cancelled) return;
				console.log("[editor-provider] ensureRegistries done");
				await gpuPromise;
				if (cancelled) return;
				console.log("[editor-provider] initializeGpuRenderer done");
				editor.renderer.setDegraded(
					!isGpuAvailable() && getCurrentPlatform() !== "android",
				);

				await startupTimer.measure("project.restore", () =>
					editor.project.loadProject({ id: projectId }),
				);
				if (cancelled) return;
				const project = editor.project.getActive();
				const storedAssets = editor.media.getAssets();
				const offlineAssets = editor.media.getOfflineAssets();
				const unprobedCount = storedAssets.filter(
					(asset) => asset.type === "video" && !asset.videoCodec,
				).length;
				let probedCount = 0;
				const assets = await mapWithConcurrency(
					storedAssets,
					4,
					async (asset) => {
						if (cancelled) return asset;
						if (asset.type !== "video" || asset.videoCodec) {
							return asset;
						}
						probedCount++;
						const label = formatLoadingItemLabel(asset.name, asset.id);
						reportProjectLoadingProgress(
							`Probing video codec: ${label} (${probedCount}/${unprobedCount})`,
						);
						try {
							const videoCodec = await probeVideoCodec(asset.source);
							return videoCodec ? { ...asset, videoCodec } : asset;
						} catch (error) {
							console.debug(
								"[editor-provider] legacy media codec probe skipped:",
								error,
							);
							return asset;
						}
					},
					{ isCancelled: () => cancelled },
				);
				if (cancelled) return;
				const allProjectAssets = [...assets, ...offlineAssets];
				reportProjectLoadingProgress("Preparing project document...");
				const document = await startupTimer.measure(
					"project.headless-document",
					() =>
						projectToHeadlessDocument(
							project,
							getCurrentPlatform(),
							allProjectAssets,
						),
				);
				if (cancelled) return;
				const workerLocatorByPath = new Map<
					string,
					Promise<string | undefined>
				>();
				const totalLocators = assets.filter(
					({ source }) =>
						source.kind === "native-path" ||
						source.kind === "app-container-path",
				).length;
				let preparedLocators = 0;
				const media = await mapWithConcurrency(
					assets,
					8,
					async (asset): Promise<MediaSourceDescriptor> => {
						const source = asset.source;
						let workerLocator: string | undefined;
						if (
							(source.kind === "native-path" ||
								source.kind === "app-container-path") &&
							mediaInputSourceAdapter.prepareWorkerSource
						) {
							const prepare = mediaInputSourceAdapter.prepareWorkerSource.bind(
								mediaInputSourceAdapter,
							);
							let pending = workerLocatorByPath.get(source.path);
							if (!pending) {
								preparedLocators++;
								const label = formatLoadingItemLabel(asset.name, asset.id);
								reportProjectLoadingProgress(
									`Preparing media source: ${label} (${preparedLocators}/${totalLocators})`,
								);
								pending = startupTimer.measure("project.worker-locator", () =>
									prepare(source.path),
								);
								workerLocatorByPath.set(source.path, pending);
							}
							workerLocator = await pending;
						}
						return mediaAssetToDescriptor(projectId, asset, workerLocator);
					},
					{ isCancelled: () => cancelled },
				);
				if (cancelled) return;
				const codecPreference = projectDecodePreferenceForMedia({
					platform: getCurrentPlatform(),
					media: allProjectAssets.map((asset) => ({
						videoCodec: asset.videoCodec,
					})),
					configured: usePreferencesStore.getState().codec.decode,
				});
				if (
					featureRegistry.getCodecBackendRouter().getSnapshot().decode
						.selected !== codecPreference
				) {
					reportProjectLoadingProgress(
						`Switching decode backend (${codecPreference})...`,
					);
					if (
						!(await featureRegistry.selectCodecBackend(
							"decode",
							codecPreference,
						))
					) {
						throw new Error(tRef.current("loading.prores_codec_unavailable"));
					}
				}
				const acquisition = await startupTimer.measure("editor.session", () =>
					acquireRuntimeSession({
						createLease: createRuntimeEngine,
						document,
						media,
						isCancelled: () => cancelled,
						publish: ({ lease, session }) => {
							headlessLeaseRef.current = lease;
							headlessSessionRef.current = session;
							editor.bindHeadlessSession(session);
						},
					}),
				);
				if (!acquisition) return;
				reportProjectLoadingProgress("Verifying project scenes...");
				await startupTimer.measure("editor.repair", () =>
					editor.scenes.repairScenes(),
				);
				if (cancelled) return;
				console.log("[editor-provider] session opened");
				setIsLoading(false);
				void ensureOptionalPlugins().catch((error) =>
					console.error("[plugins] background activation failed:", error),
				);
				loadFontAtlas();
				void editor.project.refreshProjectCoverIfNeeded(projectId);
			} catch (err) {
				if (cancelled) return;

				const isNotFound =
					err instanceof Error &&
					(err.message.includes("not found") ||
						err.message.includes("does not exist"));

				if (isNotFound) {
					try {
						const newProjectId = await editor.project.createNewProject({
							name: tRef.current("loading.untitled_project"),
						});
						router.replace(`/editor/${newProjectId}`);
					} catch (_createErr) {
						setError(tRef.current("loading.create_failed"));
						setIsLoading(false);
					}
				} else {
					const wasmPanic = (window as Window & { __wasmPanic?: string })
						.__wasmPanic;
					if (wasmPanic) {
						delete (window as Window & { __wasmPanic?: string }).__wasmPanic;
						setError(wasmPanic);
					} else {
						console.error("[editor-provider] project load failed:", err);
						setError(describeProjectLoadError(err, tRef.current));
					}
					setIsLoading(false);
				}
			}
		};

		loadProject();

		return () => {
			cancelled = true;
			unsubscribeGpuAvailability();
			const session = headlessSessionRef.current;
			headlessSessionRef.current = null;
			const lease = headlessLeaseRef.current;
			headlessLeaseRef.current = null;
			editor.bindHeadlessSession(null);
			void (async () => {
				try {
					await session?.dispose();
				} finally {
					await lease?.dispose();
				}
			})().catch((error) =>
				console.error("[editor-provider] session cleanup failed", error),
			);
		};
	}, [projectId, router]);

	if (error) {
		return (
			<div className="bg-background flex h-screen w-screen items-center justify-center">
				<div className="flex flex-col items-center gap-4">
					<p className="text-destructive text-sm">{error}</p>
				</div>
			</div>
		);
	}

	if (isLoading) {
		return <ProjectLoadingScreen detail={loadingDetail} />;
	}

	if (isExiting || !activeProject) {
		const exitingLabel = t("loading.exiting");
		return (
			<div className="bg-background flex h-screen w-screen items-center justify-center">
				<div className="flex flex-col items-center gap-4">
					<Loader2 className="text-muted-foreground size-8 animate-spin" />
					<p className="text-muted-foreground text-sm">
						{exitingLabel === "editor.loading.exiting"
							? "Exiting project..."
							: exitingLabel}
					</p>
				</div>
			</div>
		);
	}

	return (
		<PanoramaSphereProvider>
			<EditorRuntimeBindings />
			{children}
		</PanoramaSphereProvider>
	);
}

function EditorRuntimeBindings() {
	const editor = useEditor();
	const rippleEditingEnabled = useTimelineStore(
		(state) => state.rippleEditingEnabled,
	);

	useEffect(() => {
		editor.command.isRippleEnabled = rippleEditingEnabled;
	}, [editor, rippleEditingEnabled]);

	useEffect(() => {
		const handleBeforeUnload = (event: BeforeUnloadEvent) => {
			if (!editor.save.getIsDirty()) return;

			void editor.project.prepareExit();

			event.preventDefault();
			(event as unknown as { returnValue: string }).returnValue = "";
		};

		window.addEventListener("beforeunload", handleBeforeUnload);
		return () => window.removeEventListener("beforeunload", handleBeforeUnload);
	}, [editor]);

	useEditorActions();
	useKeybindingsListener();
	return null;
}

export function ProjectLoadingScreen({
	detail,
}: {
	readonly detail: string | null;
}) {
	const t = useT("editor");
	const loadingLabel = t("loading.project");
	return (
		<div className="bg-background flex h-screen w-screen items-center justify-center">
			<div className="flex max-w-md flex-col items-center gap-3 px-6 text-center">
				<Loader2 className="text-muted-foreground size-8 animate-spin" />
				<p className="text-muted-foreground text-sm">
					{loadingLabel === "editor.loading.project"
						? "Loading project..."
						: loadingLabel}
				</p>
				{detail ? (
					<p
						data-testid="project-loading-status"
						aria-live="polite"
						className="text-muted-foreground/80 max-w-full truncate font-mono text-xs"
					>
						{detail}
					</p>
				) : null}
			</div>
		</div>
	);
}
