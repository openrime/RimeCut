"use client";

import { useEffect, useState } from "react";
import type { CodecRouterSnapshot } from "@rimecut/api";
import {
	Dialog,
	DialogBody,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { Badge } from "@/components/ui/badge";
import {
	type CapabilityResult,
	type HwEncodeStatus,
	detectCapabilities,
	getWarnings,
} from "@/lib/capability/detect";
import { cn } from "@/utils/ui";
import { featureRegistry, type LoadedPluginInfo } from "@/lib/plugins/registry";
import { formatCodecMode } from "@/lib/codecs/preferences";
import { useT } from "@/lib/i18n";

interface PluginDirectoryGroup {
	readonly directory: string;
	readonly plugins: readonly LoadedPluginInfo[];
}

function getPluginDirectory(source: string): string {
	if (source.startsWith("workspace:")) return "packages";

	const normalized = source.replaceAll("\\", "/");
	if (normalized.startsWith("plugins/")) return "plugins";
	const pluginRootMarker = "/plugins/";
	const pluginRootIndex = normalized.lastIndexOf(pluginRootMarker);
	if (pluginRootIndex >= 0) {
		return normalized.slice(0, pluginRootIndex + "/plugins".length);
	}

	const lastSlash = normalized.lastIndexOf("/");
	if (lastSlash >= 0) return normalized.slice(0, lastSlash) || "/";
	const sourceKindSeparator = normalized.indexOf(":");
	return sourceKindSeparator > 0
		? normalized.slice(0, sourceKindSeparator)
		: ".";
}

function groupPluginsByDirectory(
	plugins: readonly LoadedPluginInfo[],
): PluginDirectoryGroup[] {
	const groups = new Map<string, LoadedPluginInfo[]>();
	for (const plugin of plugins) {
		const directory = getPluginDirectory(plugin.source);
		const group = groups.get(directory);
		if (group) group.push(plugin);
		else groups.set(directory, [plugin]);
	}
	return Array.from(groups, ([directory, directoryPlugins]) => ({
		directory,
		plugins: directoryPlugins.toSorted((a, b) => a.id.localeCompare(b.id)),
	})).toSorted((a, b) => a.directory.localeCompare(b.directory));
}

function LoadedPluginsSection({
	groups,
	codecSnapshot,
}: {
	groups: readonly PluginDirectoryGroup[];
	codecSnapshot: CodecRouterSnapshot;
}) {
	const t = useT("editor.dialogs");
	const count = groups.reduce(
		(total, group) => total + group.plugins.length,
		0,
	);
	return (
		<div className="flex flex-col gap-2">
			<SectionHeader>
				{t("capability.sections.loaded_plugins", { count })}
			</SectionHeader>
			{groups.length === 0 ? (
				<p className="text-muted-foreground text-sm">
					{t("capability.no_plugins")}
				</p>
			) : (
				groups.map((group) => (
					<div key={group.directory} className="rounded-md border bg-muted/20">
						<div
							className="truncate border-b px-3 py-1.5 font-mono text-xs text-muted-foreground"
							title={group.directory}
						>
							{group.directory}
						</div>
						<div className="divide-y">
							{group.plugins.map((plugin) => (
								<div
									key={plugin.id}
									className="flex items-center justify-between gap-3 px-3 py-1.5"
								>
									<code className="truncate text-xs font-medium">
										{plugin.id}
									</code>
									<div className="flex shrink-0 items-center gap-2">
										{(plugin.id === "native-codec" ||
											plugin.manifest.provides?.some(
												(entry) =>
													entry.capability === "runtime.media.codec/v1",
											)) && (
											<Badge variant="secondary" className="font-normal">
												{codecModeLabel(codecSnapshot, t)}
											</Badge>
										)}
										<span className="text-xs text-muted-foreground">
											{plugin.manifest.type} · API {plugin.manifest.apiVersion}
										</span>
									</div>
								</div>
							))}
						</div>
					</div>
				))
			)}
		</div>
	);
}

function translateCodecMode(
	mode: string,
	t?: (key: string, values?: Record<string, unknown>) => string,
): string {
	if (mode !== "web" && mode !== "native" && mode !== "auto") {
		return mode;
	}
	const fallback = formatCodecMode(mode);
	if (!t) return fallback;
	const key = `capability.codec_mode.${mode}`;
	const resolved = t(key);
	return resolved === key || resolved === `editor.dialogs.${key}`
		? fallback
		: resolved;
}

export function codecModeLabel(
	snapshot: CodecRouterSnapshot,
	t?: (key: string, values?: Record<string, unknown>) => string,
): string {
	const decodeMode = snapshot.decode.selected ?? snapshot.decode.configured;
	const encodeMode = snapshot.encode.selected ?? snapshot.encode.configured;
	if (decodeMode === encodeMode) return translateCodecMode(decodeMode, t);
	const decodeModeText = translateCodecMode(decodeMode, t);
	const encodeModeText = translateCodecMode(encodeMode, t);
	if (!t) {
		return `Decode: ${decodeModeText} · Encode: ${encodeModeText}`;
	}
	const decodeLabelRaw = t("capability.decode");
	const decodeLabel =
		decodeLabelRaw === "capability.decode" ||
		decodeLabelRaw === "editor.dialogs.capability.decode"
			? "Decode"
			: decodeLabelRaw;
	const encodeLabelRaw = t("capability.encode");
	const encodeLabel =
		encodeLabelRaw === "capability.encode" ||
		encodeLabelRaw === "editor.dialogs.capability.encode"
			? "Encode"
			: encodeLabelRaw;
	const splitRaw = t("capability.codec_mode_split", {
		decodeLabel,
		decode: decodeModeText,
		encodeLabel,
		encode: encodeModeText,
	});
	return splitRaw === "capability.codec_mode_split" ||
		splitRaw === "editor.dialogs.capability.codec_mode_split"
		? `${decodeLabel}: ${decodeModeText} · ${encodeLabel}: ${encodeModeText}`
		: splitRaw;
}

function StatusBadge({ ok }: { ok: boolean }) {
	const t = useT("editor.dialogs");
	return (
		<span
			className={cn(
				"text-sm font-medium",
				ok ? "text-green-500" : "text-red-500",
			)}
		>
			{ok
				? t("capability.status.supported")
				: t("capability.status.not_supported")}
		</span>
	);
}

function HwDecodeBadge({ status }: { status: "yes" | "no" | "unknown" }) {
	const t = useT("editor.dialogs");
	if (status === "yes") {
		return (
			<span className="text-sm font-medium text-green-500">
				{t("capability.status.likely_supported_gpu")}
			</span>
		);
	}
	if (status === "no") {
		return (
			<span className="text-sm font-medium text-red-500">
				{t("capability.status.not_available_gpu")}
			</span>
		);
	}
	return (
		<span className="text-sm font-medium text-yellow-500">
			{t("capability.status.unknown")}
		</span>
	);
}

function HwEncodeBadge({ status }: { status: HwEncodeStatus }) {
	const t = useT("editor.dialogs");
	if (status === "hw") {
		return (
			<span className="text-sm font-medium text-green-500">
				{t("capability.status.hw_accelerated")}
			</span>
		);
	}
	if (status === "sw") {
		return (
			<span className="text-sm font-medium text-yellow-500">
				{t("capability.status.software_only")}
			</span>
		);
	}
	return (
		<span className="text-sm font-medium text-red-500">
			{t("capability.status.not_supported")}
		</span>
	);
}

function CapRow({ label, value }: { label: string; value: React.ReactNode }) {
	return (
		<div className="flex justify-between items-center py-0.5">
			<span className="text-muted-foreground text-sm">{label}</span>
			<span className="text-sm font-medium">{value}</span>
		</div>
	);
}

function SectionHeader({ children }: { children: React.ReactNode }) {
	return (
		<h3 className="text-muted-foreground text-xs font-medium tracking-wide uppercase mt-2 first:mt-0">
			{children}
		</h3>
	);
}

function WarningBlock({ message }: { message: string }) {
	return (
		<div className="rounded-md border border-red-500/30 bg-red-500/10 px-3 py-2 text-sm text-red-500">
			{message}
		</div>
	);
}

function HevcWindowsSetupBlock({ hevcSupported }: { hevcSupported: boolean }) {
	const borderColor = hevcSupported
		? "border-green-500/30 bg-green-500/10"
		: "border-yellow-500/30 bg-yellow-500/10";
	return (
		<div
			className={`rounded-md border ${borderColor} px-3 py-2 text-sm text-muted-foreground flex flex-col gap-2`}
		>
			<p className="font-medium">
				{hevcSupported
					? "HEVC decode is available."
					: "HEVC decode is not available. HEVC video (e.g. Insta360 .insv) cannot be previewed."}
			</p>
			<p className="font-medium mt-1">
				{hevcSupported ? "HEVC Extension setup reference:" : "How to fix:"}
			</p>
			<ol className="list-decimal list-inside flex flex-col gap-1">
				<li>
					Install{" "}
					<a
						href="https://apps.microsoft.com/detail/9nmzlz57r3t7"
						target="_blank"
						rel="noopener noreferrer"
						className="underline text-primary hover:text-primary/80"
					>
						HEVC Video Extensions
					</a>{" "}
					from Microsoft Store (paid, ~$0.99), or install the{" "}
					<a
						href="https://apps.microsoft.com/detail/9n4wgh0z6vhq"
						target="_blank"
						rel="noopener noreferrer"
						className="underline text-primary hover:text-primary/80"
					>
						HEVC Video Extensions from Device Manufacturer
					</a>{" "}
					(free, if available for your device)
				</li>
				<li>
					If your PC has both integrated (Intel/AMD) and discrete (NVIDIA) GPUs,
					set Chrome/Edge to use the discrete GPU:
					<ul className="list-disc list-inside ml-4 mt-1 flex flex-col gap-0.5 text-xs">
						<li>
							Open <strong>Settings → System → Display → Graphics</strong>
						</li>
						<li>
							Click <strong>Browse</strong>, find and add{" "}
							<code className="bg-muted px-1 py-0.5 rounded">chrome.exe</code>{" "}
							or{" "}
							<code className="bg-muted px-1 py-0.5 rounded">msedge.exe</code>
						</li>
						<li>
							Click the app → <strong>Options</strong> → select{" "}
							<strong>High performance</strong> → Save
						</li>
						<li>Restart the browser</li>
					</ul>
				</li>
				<li>Restart Chrome / Edge after installation or GPU switch</li>
				<li>
					Verify: open{" "}
					<code className="bg-muted px-1 py-0.5 rounded text-xs">
						chrome://gpu
					</code>{" "}
					and search for{" "}
					<code className="bg-muted px-1 py-0.5 rounded text-xs">HEVC</code> —
					it should appear under Video Acceleration
				</li>
			</ol>
			<p className="text-xs mt-1 opacity-70">
				Windows requires the HEVC extension for hardware-accelerated HEVC decode
				in browsers. Laptops with dual GPUs (iGPU + dGPU) often default to the
				integrated GPU for browsers, which may have weaker HEVC decode
				performance. macOS and most Linux distributions include HEVC support by
				default.
			</p>
		</div>
	);
}

function WebView28KEncodeBlock() {
	return (
		<div className="rounded-md border border-blue-500/30 bg-blue-500/10 px-3 py-2 text-sm text-muted-foreground flex flex-col gap-2">
			<p className="font-medium">
				8K hardware encode: requires WebView2's GPU process to run on a discrete
				GPU (NVIDIA/AMD dGPU or Intel Arc). Laptops with an iGPU + dGPU normally
				route WebView2 to the iGPU, which caps HW encode at 4K.
			</p>

			<p className="font-medium mt-1">
				RimeCut default (path C — already applied):
			</p>
			<p className="text-xs">
				The Tauri host sets{" "}
				<code className="bg-muted px-1 py-0.5 rounded text-xs">
					--force_high_performance_gpu
				</code>{" "}
				on WebView2 startup, so Chromium's GPU process asks Windows for the
				high-performance adapter (
				<code className="bg-muted px-1 py-0.5 rounded text-xs">
					DXGI_GPU_PREFERENCE_HIGH_PERFORMANCE
				</code>
				). This survives WebView2 auto-updates and does not depend on any
				per-user OS setting. If 8K is greyed out in the export panel after this,
				either your Chromium version is too old, or the following fallbacks are
				needed.
			</p>

			<p className="font-medium mt-1">
				Fallback A — Windows Graphics Settings:
			</p>
			<ol className="list-decimal list-inside flex flex-col gap-1 text-xs">
				<li>
					Open <strong>Settings → System → Display → Graphics</strong>
				</li>
				<li>
					Choose <strong>Desktop app</strong>, click <strong>Browse</strong>
				</li>
				<li>
					Paste this into the file-dialog address bar and press Enter:
					<div className="mt-1 rounded bg-muted px-2 py-1 font-mono text-[11px] break-all">
						C:\Program Files (x86)\Microsoft\EdgeWebView\Application
					</div>
				</li>
				<li>
					Open the current version subfolder (e.g.{" "}
					<code className="bg-muted px-1 py-0.5 rounded">151.0.4129.78</code>)
					and add{" "}
					<code className="bg-muted px-1 py-0.5 rounded">
						msedgewebview2.exe
					</code>
				</li>
				<li>
					Click the app → <strong>Options</strong> → select{" "}
					<strong>High performance</strong> → Save
				</li>
				<li>Fully quit RimeCut (including tray/background) and relaunch</li>
			</ol>
			<p className="text-[11px] opacity-70">
				Windows entries are keyed by full path — they get invalidated whenever
				WebView2 auto-updates to a new version subfolder.
			</p>

			<p className="font-medium mt-1">Fallback B — NVIDIA Control Panel:</p>
			<ol className="list-decimal list-inside flex flex-col gap-1 text-xs">
				<li>
					Right-click desktop → <strong>NVIDIA Control Panel</strong> → 3D
					Settings → Manage 3D Settings → <strong>Program Settings</strong>
				</li>
				<li>
					<strong>Add</strong> →{" "}
					<code className="bg-muted px-1 py-0.5 rounded">
						msedgewebview2.exe
					</code>{" "}
					under{" "}
					<code className="bg-muted px-1 py-0.5 rounded">
						C:\Program Files
						(x86)\Microsoft\EdgeWebView\Application\&lt;version&gt;\
					</code>
				</li>
				<li>
					Preferred graphics processor →{" "}
					<strong>High-performance NVIDIA processor</strong>
				</li>
				<li>Apply, then relaunch RimeCut</li>
			</ol>
			<p className="text-[11px] opacity-70">
				NVIDIA matches by process image; survives WebView2 auto-updates better
				than fallback A.
			</p>

			<p className="font-medium mt-1">Verify:</p>
			<p className="text-xs">
				DevTools console:{" "}
				<code className="bg-muted px-1 py-0.5 rounded text-[11px]">
					{`(await (await navigator.gpu.requestAdapter({powerPreference:"high-performance"})).requestAdapterInfo()).device`}
				</code>
				. Expect a discrete GPU name (RTX/Radeon RX/Arc). Then reopen the export
				panel — supported resolutions light up automatically.
			</p>

			<p className="text-[11px] mt-1 opacity-70">
				Hardware limits still apply after switching GPU: AMD VCN 3 iGPU caps at
				4K encode; NVENC on Ampere/Ada supports HEVC up to 8192×8192 but H.264
				is capped at 4K. If a resolution stays greyed after switching, the
				target codec exceeds that GPU's fixed-function encoder.
			</p>
		</div>
	);
}

export function CapabilityDialog({
	isOpen,
	onOpenChange,
}: {
	isOpen: boolean;
	onOpenChange: (open: boolean) => void;
}) {
	const t = useT("editor.dialogs");
	const [cap, setCap] = useState<CapabilityResult | null>(null);
	const [loading, setLoading] = useState(false);
	const codecRouter = featureRegistry.getCodecBackendRouter();
	const [codecSnapshot, setCodecSnapshot] = useState<CodecRouterSnapshot>(() =>
		codecRouter.getSnapshot(),
	);

	useEffect(() => {
		if (!isOpen) return;
		setCodecSnapshot(codecRouter.getSnapshot());
		setCap(null);
		setLoading(true);
		detectCapabilities()
			.then(setCap)
			.finally(() => setLoading(false));
	}, [codecRouter, isOpen]);

	useEffect(
		() =>
			codecRouter.subscribe(() => setCodecSnapshot(codecRouter.getSnapshot())),
		[codecRouter],
	);

	const warnings = cap ? getWarnings(cap) : [];
	const pluginGroups = groupPluginsByDirectory(
		featureRegistry.getLoadedPlugins(),
	);

	return (
		<Dialog open={isOpen} onOpenChange={onOpenChange}>
			<DialogContent
				className="flex max-h-[80vh] max-w-lg flex-col p-0"
				onOpenAutoFocus={(e) => e.preventDefault()}
			>
				<DialogHeader>
					<DialogTitle>{t("capability.title")}</DialogTitle>
					<DialogDescription className="sr-only">
						{t("capability.description")}
					</DialogDescription>
				</DialogHeader>

				<DialogBody className="scrollbar-thin grow overflow-y-auto">
					{loading && (
						<div className="flex items-center justify-center py-8">
							<Spinner className="size-5" />
						</div>
					)}

					{cap && (
						<div className="flex flex-col gap-4">
							{/* WebGPU */}
							<div className="flex flex-col gap-1">
								<SectionHeader>{t("capability.sections.webgpu")}</SectionHeader>
								<CapRow
									label="Available"
									value={<StatusBadge ok={cap.webgpu.available} />}
								/>
								{cap.webgpu.available && (
									<>
										<CapRow
											label="Adapter"
											value={
												<code className="text-xs bg-muted px-1.5 py-0.5 rounded max-w-[240px] truncate inline-block">
													{cap.webgpu.adapter}
												</code>
											}
										/>
										{cap.webgpu.backend && (
											<CapRow label="Backend" value={cap.webgpu.backend} />
										)}
									</>
								)}
							</div>

							{/* WASM */}
							<div className="flex flex-col gap-1">
								<SectionHeader>{t("capability.sections.wasm")}</SectionHeader>
								<CapRow
									label="Available"
									value={<StatusBadge ok={cap.wasm.available} />}
								/>
								<CapRow
									label="SIMD"
									value={<StatusBadge ok={cap.wasm.simd} />}
								/>
								<CapRow
									label="Threads"
									value={<StatusBadge ok={cap.wasm.threads} />}
								/>
							</div>

							{/* WebCodecs Decode */}
							<div className="flex flex-col gap-1">
								<SectionHeader>
									{t("capability.sections.webcodecs_decode")}
								</SectionHeader>
								{!cap.webcodecs.available ? (
									<CapRow
										label="Available"
										value={<StatusBadge ok={false} />}
									/>
								) : (
									<>
										<CapRow
											label="H.264 4K Decode"
											value={<StatusBadge ok={cap.webcodecs.h264Decode} />}
										/>
										<CapRow
											label="H.264 4K HW Decode"
											value={
												<HwDecodeBadge status={cap.webcodecs.h264HwDecode} />
											}
										/>
										<CapRow
											label="H.265 4K Decode"
											value={<StatusBadge ok={cap.webcodecs.h265Decode} />}
										/>
										<CapRow
											label="H.265 4K HW Decode"
											value={
												<HwDecodeBadge status={cap.webcodecs.h265HwDecode} />
											}
										/>
										<CapRow
											label="VP9 4K Decode"
											value={<StatusBadge ok={cap.webcodecs.vp9Decode} />}
										/>
										<CapRow
											label="AV1 4K Decode"
											value={<StatusBadge ok={cap.webcodecs.av1Decode} />}
										/>
									</>
								)}
							</div>

							{/* WebCodecs Encode */}
							{cap.webcodecs.available && (
								<div className="flex flex-col gap-1">
									<SectionHeader>
										{t("capability.sections.webcodecs_encode")}
									</SectionHeader>
									<CapRow
										label="H.264 Encode"
										value={<HwEncodeBadge status={cap.webcodecs.h264Encode} />}
									/>
									<CapRow
										label="H.265 Encode"
										value={<HwEncodeBadge status={cap.webcodecs.h265Encode} />}
									/>
									<CapRow
										label="VP9 Encode"
										value={<HwEncodeBadge status={cap.webcodecs.vp9Encode} />}
									/>
									<CapRow
										label="AV1 Encode"
										value={<HwEncodeBadge status={cap.webcodecs.av1Encode} />}
									/>
								</div>
							)}

							{/* Canvas */}
							<div className="flex flex-col gap-1">
								<SectionHeader>{t("capability.sections.canvas")}</SectionHeader>
								<CapRow
									label="OffscreenCanvas"
									value={<StatusBadge ok={cap.canvas.offscreenCanvas} />}
								/>
							</div>

							<LoadedPluginsSection
								groups={pluginGroups}
								codecSnapshot={codecSnapshot}
							/>

							{/* Windows HEVC Setup Guide — always shown on Windows */}
							{cap.isWindows && (
								<div className="flex flex-col gap-1">
									<SectionHeader>
										{t("capability.sections.windows_hevc_setup")}
									</SectionHeader>
									<HevcWindowsSetupBlock
										hevcSupported={cap.webcodecs.h265Decode}
									/>
								</div>
							)}

							{/* Windows WebView2 8K encode Setup — always shown on Windows */}
							{cap.isWindows && (
								<div className="flex flex-col gap-1">
									<SectionHeader>
										{t("capability.sections.windows_webview2_8k_setup")}
									</SectionHeader>
									<WebView28KEncodeBlock />
								</div>
							)}

							{/* Warnings */}
							{warnings.length > 0 && (
								<div className="flex flex-col gap-2">
									<SectionHeader>
										{t("capability.sections.warnings")}
									</SectionHeader>
									{warnings.map((w) => (
										<WarningBlock key={w} message={w} />
									))}
								</div>
							)}
						</div>
					)}
				</DialogBody>

				<DialogFooter>
					<Button variant="outline" onClick={() => onOpenChange(false)}>
						{t("capability.close")}
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}
