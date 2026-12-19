"use client";

import { useEffect, useRef, useState } from "react";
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

interface EditorProviderProps {
	projectId: string;
	children: React.ReactNode;
}

/**
 * A worker reject crosses the realm boundary as a plain `{ code, message }`
 * object (or a string from a Tauri command), so `instanceof Error` alone
 * reduced every such failure to "Failed to load project" with no cause.
 */
function describeProjectLoadError(error: unknown): string {
	if (error instanceof Error) return error.message;
	if (typeof error === "string" && error.length > 0) return error;
	if (error && typeof error === "object") {
		const record = error as { code?: unknown; message?: unknown };
		const detail = [record.code, record.message].filter(
			(part): part is string => typeof part === "string" && part.length > 0,
		);
		if (detail.length > 0)
			return `Failed to load project: ${detail.join(": ")}`;
	}
	return "Failed to load project";
}

export function EditorProvider({ projectId, children }: EditorProviderProps) {
	const [activeProject, isExiting] = useEditor((e) => [
		e.project.getActiveOrNull(),
		e.project.getIsExiting(),
	]);
	const router = useRouter();
	const [isLoading, setIsLoading] = useState(true);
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
				await startupTimer.measure("editor.gpu", initializeGpuRenderer);
				if (cancelled) return;
				console.log("[editor-provider] initializeGpuRenderer done");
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
				editor.renderer.setDegraded(
					!isGpuAvailable() && getCurrentPlatform() !== "android",
				);

				await startupTimer.measure("project.restore", () =>
					editor.project.loadProject({ id: projectId }),
				);
				if (cancelled) return;
				const project = editor.project.getActive();
				const storedAssets = editor.media.getAssets();
				const assets: typeof storedAssets = [];
				for (const asset of storedAssets) {
					if (cancelled) return;
					if (asset.type !== "video" || asset.videoCodec) {
						assets.push(asset);
						continue;
					}
					try {
						const videoCodec = await probeVideoCodec(asset.source);
						assets.push(videoCodec ? { ...asset, videoCodec } : asset);
					} catch (error) {
						console.debug(
							"[editor-provider] legacy media codec probe skipped:",
							error,
						);
						assets.push(asset);
					}
				}
				const document = await startupTimer.measure(
					"project.headless-document",
					() =>
						projectToHeadlessDocument(project, getCurrentPlatform(), assets),
				);
				if (cancelled) return;
				const media: MediaSourceDescriptor[] = [];
				for (const asset of assets) {
					const source = asset.source;
					const workerLocator =
						source.kind === "native-path" ||
						source.kind === "app-container-path"
							? await startupTimer.measure("project.worker-locator", () =>
									mediaInputSourceAdapter.prepareWorkerSource?.(source.path),
								)
							: undefined;
					if (cancelled) return;
					media.push(mediaAssetToDescriptor(projectId, asset, workerLocator));
				}
				const codecPreference = projectDecodePreferenceForMedia({
					platform: getCurrentPlatform(),
					media: assets.map((asset) => ({ videoCodec: asset.videoCodec })),
					configured: usePreferencesStore.getState().codec.decode,
				});
				if (
					featureRegistry.getCodecBackendRouter().getSnapshot().decode
						.selected !== codecPreference
				) {
					if (
						!(await featureRegistry.selectCodecBackend(
							"decode",
							codecPreference,
						))
					) {
						throw new Error(
							"Unable to activate the codec/GPU pair required for ProRes media",
						);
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
			} catch (err) {
				if (cancelled) return;

				const isNotFound =
					err instanceof Error &&
					(err.message.includes("not found") ||
						err.message.includes("does not exist"));

				if (isNotFound) {
					try {
						const newProjectId = await editor.project.createNewProject({
							name: "Untitled Project",
						});
						router.replace(`/editor/${newProjectId}`);
					} catch (_createErr) {
						setError("Failed to create project");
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
						setError(describeProjectLoadError(err));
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
		return (
			<div className="bg-background flex h-screen w-screen items-center justify-center">
				<div className="flex flex-col items-center gap-4">
					<Loader2 className="text-muted-foreground size-8 animate-spin" />
					<p className="text-muted-foreground text-sm">Loading project...</p>
				</div>
			</div>
		);
	}

	if (isExiting || !activeProject) {
		return (
			<div className="bg-background flex h-screen w-screen items-center justify-center">
				<div className="flex flex-col items-center gap-4">
					<Loader2 className="text-muted-foreground size-8 animate-spin" />
					<p className="text-muted-foreground text-sm">Exiting project...</p>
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
