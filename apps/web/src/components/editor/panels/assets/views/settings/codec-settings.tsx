"use client";

import { useEffect, useState } from "react";
import { toast } from "sonner";
import type {
	CodecBackendPreference,
	CodecRouterSnapshot,
	RimeCutPlatform,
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
import {
	resolveProjectCodecSelection,
	type ProresCodecOverrideReason,
} from "@/lib/codecs/project-codec-policy";
import { featureRegistry } from "@/lib/plugins/registry";
import { usePreferencesStore } from "@/stores/preferences-store";
import { useEditor } from "@/hooks/use-editor";
import { getCurrentPlatform } from "@/lib/plugins/platform";

import { useT } from "@/lib/i18n";

export const PRORES_CODEC_OVERRIDE_TOAST_ID = "codec-prores-override";

export function showProresCodecOverrideToast({
	reason,
	t,
}: {
	reason: ProresCodecOverrideReason;
	t: (key: string) => string;
}): void {
	const titleKey =
		reason === "prores-requires-web"
			? "assets.settings.codecs.prores_web_locked_title"
			: "assets.settings.codecs.prores_native_locked_title";
	const descriptionKey =
		reason === "prores-requires-web"
			? "assets.settings.codecs.prores_web_locked_description"
			: "assets.settings.codecs.prores_native_locked_description";
	toast.warning(t(titleKey), {
		id: PRORES_CODEC_OVERRIDE_TOAST_ID,
		description: t(descriptionKey),
	});
}

export async function applyCodecBackendSelection({
	requestedPreference,
	platform,
	mediaAssets,
	routerSnapshot,
	setCodecBackend,
	selectCodecBackend,
	setSwitching,
	notifyOverride,
}: {
	requestedPreference: CodecBackendPreference;
	platform: RimeCutPlatform;
	mediaAssets: readonly { readonly videoCodec?: string }[];
	routerSnapshot: CodecRouterSnapshot;
	setCodecBackend: (preference: CodecBackendPreference) => void;
	selectCodecBackend: (preference: CodecBackendPreference) => Promise<boolean>;
	setSwitching: (switching: boolean) => void;
	notifyOverride: (reason: ProresCodecOverrideReason) => void;
}): Promise<void> {
	const resolution = resolveProjectCodecSelection({
		platform,
		media: mediaAssets,
		requested: requestedPreference,
	});
	const preference = resolution.preference;
	if (resolution.overrideReason) {
		notifyOverride(resolution.overrideReason);
		if (
			routerSnapshot.selected === preference &&
			routerSnapshot.configured === preference &&
			routerSnapshot.terminalError === null
		) {
			return;
		}
	}
	if (!resolution.hasProres) {
		setCodecBackend(preference);
	}
	setSwitching(true);
	try {
		await selectCodecBackend(preference);
	} finally {
		setSwitching(false);
	}
}

export function CodecSettings() {
	const t = useT("editor.panels");
	const router = featureRegistry.getCodecBackendRouter();
	const [snapshot, setSnapshot] = useState<CodecRouterSnapshot>(() =>
		router.getSnapshot(),
	);
	const [switching, setSwitching] = useState(false);
	const [diagnosticsResult, setDiagnosticsResult] = useState<string | null>(
		null,
	);
	const setCodecBackend = usePreferencesStore((state) => state.setCodecBackend);
	const mediaAssets = useEditor((editor) => editor.media.getAssets());

	useEffect(
		() => router.subscribe(() => setSnapshot(router.getSnapshot())),
		[router],
	);

	const selectBackend = async (requestedPreference: CodecBackendPreference) => {
		await applyCodecBackendSelection({
			requestedPreference,
			platform: getCurrentPlatform(),
			mediaAssets,
			routerSnapshot: router.getSnapshot(),
			setCodecBackend,
			selectCodecBackend: (preference) =>
				featureRegistry.selectCodecBackend(preference),
			setSwitching,
			notifyOverride: (reason) =>
				showProresCodecOverrideToast({
					reason,
					t,
				}),
		});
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

	const decodeCapability = snapshot.capabilities?.decode;
	const encodeCapability = snapshot.capabilities?.encode;

	return (
		<div className="flex flex-col gap-3 p-3">
			<p className="text-muted-foreground text-xs">
				{t("assets.settings.codecs.description")}
			</p>
			<section className="flex flex-col gap-3 rounded-md border p-3">
				<div className="flex items-center justify-between gap-3">
					<div>
						<h3 className="text-sm font-medium">
							{t("assets.settings.codecs.backend")}
						</h3>
						<p className="text-muted-foreground text-[11px]">
							{t("assets.settings.codecs.active", {
								value:
									snapshot.selected ??
									t("assets.settings.codecs.selected_none"),
							})}
						</p>
					</div>
					<Select
						value={snapshot.configured}
						disabled={switching}
						onValueChange={(value) =>
							selectBackend(value as CodecBackendPreference)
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
							{router
								.list()
								.filter(
									(backend) => backend.id !== "native" && backend.id !== "web",
								)
								.map((backend) => (
									<SelectItem key={backend.id} value={backend.id}>
										{backend.label ?? backend.id}
									</SelectItem>
								))}
						</SelectContent>
					</Select>
				</div>

				{decodeCapability && (
					<div className="flex flex-col gap-1.5 border-t pt-2.5">
						<h4 className="text-xs font-medium">
							{t("assets.settings.codecs.operation_decode")}
						</h4>
						<dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-[11px]">
							<dt className="text-muted-foreground">
								{t("assets.settings.codecs.path")}
							</dt>
							<dd>
								{decodeCapability.path ??
									t("assets.settings.codecs.unspecified")}
							</dd>
							<dt className="text-muted-foreground">
								{t("assets.settings.codecs.codecs")}
							</dt>
							<dd>
								{decodeCapability.codecs.join(", ") ||
									t("assets.settings.codecs.none_reported")}
							</dd>
							<dt className="text-muted-foreground">
								{t("assets.settings.codecs.gpu_interop")}
							</dt>
							<dd>
								{decodeCapability.gpuInterop ?? t("assets.settings.codecs.no")}
							</dd>
							<dt className="text-muted-foreground">
								{t("assets.settings.codecs.sources")}
							</dt>
							<dd>{decodeCapability.sourceKinds.join(", ")}</dd>
							<dt className="text-muted-foreground">
								{t("assets.settings.codecs.dual_track")}
							</dt>
							<dd>
								{decodeCapability.dualTrack
									? t("assets.settings.codecs.yes")
									: t("assets.settings.codecs.no")}
							</dd>
						</dl>
					</div>
				)}

				{encodeCapability && (
					<div className="flex flex-col gap-1.5 border-t pt-2.5">
						<h4 className="text-xs font-medium">
							{t("assets.settings.codecs.operation_encode")}
						</h4>
						{encodeCapability.available ? (
							<dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-[11px]">
								<dt className="text-muted-foreground">
									{t("assets.settings.codecs.path")}
								</dt>
								<dd>
									{encodeCapability.path ??
										t("assets.settings.codecs.unspecified")}
								</dd>
								<dt className="text-muted-foreground">
									{t("assets.settings.codecs.codecs")}
								</dt>
								<dd>
									{encodeCapability.codecs.join(", ") ||
										t("assets.settings.codecs.none_reported")}
								</dd>
								<dt className="text-muted-foreground">
									{t("assets.settings.codecs.audio_mux")}
								</dt>
								<dd>
									{encodeCapability.audioMux
										? t("assets.settings.codecs.yes")
										: t("assets.settings.codecs.no")}
								</dd>
								<dt className="text-muted-foreground">
									{t("assets.settings.codecs.gpu_input")}
								</dt>
								<dd>
									{encodeCapability.gpuInput
										? t("assets.settings.codecs.yes")
										: t("assets.settings.codecs.no")}
								</dd>
							</dl>
						) : (
							<p className="text-muted-foreground text-[11px]">
								{t("assets.settings.codecs.encode_unavailable_web_fallback")}
							</p>
						)}
					</div>
				)}

				{snapshot.terminalError && (
					<div className="rounded bg-destructive/10 p-2 text-[11px] text-destructive">
						<div className="font-medium">{snapshot.terminalError.code}</div>
						<div>{snapshot.terminalError.platformDetail}</div>
						<Button
							className="mt-2 h-7 text-[11px]"
							variant="outline"
							disabled={switching}
							onClick={() => selectBackend(snapshot.configured)}
						>
							{t("assets.settings.codecs.retry")}
						</Button>
					</div>
				)}
			</section>
			<p className="text-muted-foreground text-[11px]">
				{t("assets.settings.codecs.fallback_count", {
					count: snapshot.autoFallbackCount,
				})}
			</p>
			{canPersistCodecDiagnostics && (
				<div className="flex flex-col items-start gap-1">
					<Button variant="outline" size="sm" onClick={saveDiagnostics}>
						{t("assets.settings.codecs.save_diagnostics")}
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
