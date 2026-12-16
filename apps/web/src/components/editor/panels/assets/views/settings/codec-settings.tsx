"use client";

import { useEffect, useState } from "react";
import type {
	CodecBackendOperation,
	CodecBackendPreference,
	CodecRouterSnapshot,
} from "@rimecut/api";
import { Button } from "@/components/ui/button";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/ui/select";
import {
	canPersistCodecDiagnostics,
	persistCodecDiagnostics,
} from "@/lib/codecs/diagnostics";
import { featureRegistry } from "@/lib/plugins/registry";
import { usePreferencesStore } from "@/stores/preferences-store";
import { useEditor } from "@/hooks/use-editor";
import { getCurrentPlatform } from "@/lib/plugins/platform";
import { projectDecodePreferenceForMedia } from "@/lib/codecs/project-codec-policy";

import { useT } from "@/lib/i18n";

const OPERATIONS: readonly CodecBackendOperation[] = ["decode", "encode"];

export function CodecSettings() {
	const t = useT("editor.panels");
	const router = featureRegistry.getCodecBackendRouter();
	const [snapshot, setSnapshot] = useState<CodecRouterSnapshot>(() =>
		router.getSnapshot(),
	);
	const [switching, setSwitching] = useState<CodecBackendOperation | null>(
		null,
	);
	const [diagnosticsResult, setDiagnosticsResult] = useState<string | null>(
		null,
	);
	const setCodecBackend = usePreferencesStore((state) => state.setCodecBackend);
	const mediaAssets = useEditor((editor) => editor.media.getAssets());

	useEffect(
		() => router.subscribe(() => setSnapshot(router.getSnapshot())),
		[router],
	);

	const selectBackend = async (
		operation: CodecBackendOperation,
		requestedPreference: CodecBackendPreference,
	) => {
		const hasProres =
			operation === "decode" &&
			mediaAssets.some((asset) => asset.videoCodec === "prores");
		const preference = hasProres
			? projectDecodePreferenceForMedia({
					platform: getCurrentPlatform(),
					media: mediaAssets.map((asset) => ({ videoCodec: asset.videoCodec })),
					configured: requestedPreference,
				})
			: requestedPreference;
		if (!hasProres) setCodecBackend(operation, preference);
		setSwitching(operation);
		try {
			await featureRegistry.selectCodecBackend(operation, preference);
		} finally {
			setSwitching(null);
		}
	};

	const saveDiagnostics = async () => {
		try {
			const diagnostics = await router.getDiagnostics();
			const path = await persistCodecDiagnostics({
				capturedAt: new Date().toISOString(),
				diagnostics,
			});
			setDiagnosticsResult(t("assets.settings.codecs.saved", { path }));
		} catch (error) {
			setDiagnosticsResult(
				error instanceof Error ? error.message : String(error),
			);
		}
	};

	return (
		<div className="flex flex-col gap-3 p-3">
			<p className="text-muted-foreground text-xs">
				{t("assets.settings.codecs.description")}
			</p>
			{OPERATIONS.map((operation) => {
				const state = snapshot[operation];
				const capability = state.capabilities?.[operation];
				return (
					<section
						key={operation}
						className="flex flex-col gap-2 rounded-md border p-3"
					>
						<div className="flex items-center justify-between gap-3">
							<div>
								<h3 className="text-sm font-medium capitalize">{operation}</h3>
								<p className="text-muted-foreground text-[11px]">
									{t("assets.settings.codecs.active", {
										value: state.selected ?? "none",
									})}
								</p>
							</div>
							<Select
								value={state.configured}
								disabled={switching !== null}
								onValueChange={(value) =>
									selectBackend(operation, value as CodecBackendPreference)
								}
							>
								<SelectTrigger className="w-32">
									<SelectValue />
								</SelectTrigger>
								<SelectContent>
									<SelectItem value="native" disabled={!router.get("native")}>
										{t("assets.settings.codecs.native")}
									</SelectItem>
									<SelectItem value="web">
										{t("assets.settings.codecs.web")}
									</SelectItem>
								</SelectContent>
							</Select>
						</div>

						{capability && (
							<dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-[11px]">
								<dt className="text-muted-foreground">
									{t("assets.settings.codecs.path")}
								</dt>
								<dd>
									{capability.path ?? t("assets.settings.codecs.unspecified")}
								</dd>
								<dt className="text-muted-foreground">
									{t("assets.settings.codecs.codecs")}
								</dt>
								<dd>
									{capability.codecs?.join(", ") ||
										t("assets.settings.codecs.none_reported")}
								</dd>
								{"gpuInterop" in capability && (
									<>
										<dt className="text-muted-foreground">
											{t("assets.settings.codecs.gpu_interop")}
										</dt>
										<dd>
											{capability.gpuInterop ?? t("assets.settings.codecs.no")}
										</dd>
									</>
								)}
								{operation === "decode" && "sourceKinds" in capability && (
									<>
										<dt className="text-muted-foreground">
											{t("assets.settings.codecs.sources")}
										</dt>
										<dd>{capability.sourceKinds.join(", ")}</dd>
										<dt className="text-muted-foreground">
											{t("assets.settings.codecs.dual_track")}
										</dt>
										<dd>
											{capability.dualTrack
												? t("assets.settings.codecs.yes")
												: t("assets.settings.codecs.no")}
										</dd>
									</>
								)}
								{operation === "encode" && "audioMux" in capability && (
									<>
										<dt className="text-muted-foreground">
											{t("assets.settings.codecs.audio_mux")}
										</dt>
										<dd>
											{capability.audioMux
												? t("assets.settings.codecs.yes")
												: t("assets.settings.codecs.no")}
										</dd>
										<dt className="text-muted-foreground">
											{t("assets.settings.codecs.gpu_input")}
										</dt>
										<dd>
											{capability.gpuInput
												? t("assets.settings.codecs.yes")
												: t("assets.settings.codecs.no")}
										</dd>
									</>
								)}
							</dl>
						)}

						{state.terminalError && (
							<div className="rounded bg-destructive/10 p-2 text-[11px] text-destructive">
								<div className="font-medium">{state.terminalError.code}</div>
								<div>{state.terminalError.platformDetail}</div>
								<Button
									className="mt-2 h-7 text-[11px]"
									variant="outline"
									disabled={switching !== null}
									onClick={() => selectBackend(operation, state.configured)}
								>
									Retry
								</Button>
							</div>
						)}
					</section>
				);
			})}
			<p className="text-muted-foreground text-[11px]">
				Automatic fallback count: {snapshot.autoFallbackCount}
			</p>
			{canPersistCodecDiagnostics && (
				<div className="flex flex-col items-start gap-1">
					<Button variant="outline" size="sm" onClick={saveDiagnostics}>
						Save sanitized diagnostics
					</Button>
					{diagnosticsResult && (
						<p className="text-muted-foreground text-[11px]">
							{diagnosticsResult}
						</p>
					)}
				</div>
			)}
		</div>
	);
}
