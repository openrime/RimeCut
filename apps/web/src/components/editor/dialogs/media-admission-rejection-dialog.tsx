"use client";

import { useState } from "react";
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
import { useMediaAdmissionStore } from "@/stores/media-admission-store";
import { useT } from "@/lib/i18n";
import { AlertCircle, Check, Copy, Loader2 } from "lucide-react";
import { useEditor } from "@/hooks/use-editor";
import { executeMediaRepair } from "@/lib/media/media-admission";
export function MediaAdmissionRejectionDialog() {
	const isOpen = useMediaAdmissionStore((state) => state.isOpen);
	const rejections = useMediaAdmissionStore((state) => state.rejections);
	const close = useMediaAdmissionStore((state) => state.close);
	const busyIds = useMediaAdmissionStore((state) => state.busyIds);
	const errors = useMediaAdmissionStore((state) => state.errors);
	const diagnostics = useMediaAdmissionStore((state) => state.diagnostics);
	const editor = useEditor();
	const t = useT("editor.dialogs");
	const [copiedId, setCopiedId] = useState<string | null>(null);
	const [copyErrorId, setCopyErrorId] = useState<string | null>(null);

	const handleCopy = async (id: string, command: string) => {
		try {
			await navigator.clipboard.writeText(command);
			setCopyErrorId(null);
			setCopiedId(id);
			setTimeout(() => {
				setCopiedId((current) => (current === id ? null : current));
			}, 2000);
		} catch (err) {
			console.error("Failed to copy command:", err);
			setCopyErrorId(id);
			setTimeout(() => {
				setCopyErrorId((current) => (current === id ? null : current));
			}, 3000);
		}
	};

	if (!isOpen || rejections.length === 0) return null;

	const first = rejections[0];
	const namespace = first.i18nNamespace ?? "editor.dialogs.media_admission";
	const title = first.title ?? t(`${namespace}.title`);
	const description = first.description ?? t(`${namespace}.description`);
	const docsHelpButton =
		first.docsHelpButton ?? t(`${namespace}.docs_help_button`);
	const conversionHelp =
		first.conversionHelp ?? t(`${namespace}.conversion_help`);

	return (
		<Dialog open={isOpen} onOpenChange={(open) => !open && close()}>
			<DialogContent className="flex max-h-[85vh] max-w-2xl flex-col p-0">
				<DialogHeader className="p-6 pb-2">
					<DialogTitle className="text-xl font-semibold">{title}</DialogTitle>
					<DialogDescription className="text-sm text-muted-foreground">
						{description}
					</DialogDescription>
				</DialogHeader>

				<DialogBody className="scrollbar-thin flex flex-col gap-4 overflow-y-auto px-6 py-2">
					{(docsHelpButton || conversionHelp) && (
						<details className="rounded border border-border p-3 text-sm">
							<summary className="cursor-pointer">{docsHelpButton}</summary>
							<p className="mt-2 text-muted-foreground">{conversionHelp}</p>
						</details>
					)}
					{rejections.map((item) => {
						const ns = item.i18nNamespace ?? "editor.dialogs.media_admission";
						const explanation = item.commandExplanationKey
							? t(`${ns}.${item.commandExplanationKey}`)
							: item.commandExplanation;
						const detectedLabel = t(`${ns}.detected_version_label`);
						const supportedLabel = t(`${ns}.supported_version_label`);
						const transferStatusLabel = t(`${ns}.status_transfer_required`);
						const invalidStatusLabel = t(`${ns}.status_invalid`);
						const commandLabel = t(`${ns}.transfer_command_label`);
						const copyCmdText = t(`${ns}.copy_command`);
						const copiedText = t(`${ns}.copied`);
						const copyFailedText = t(`${ns}.copy_failed`);
						const unknownVersion = t(`${ns}.unknown_version`);

						const isBusy = Boolean(busyIds[item.id]);
						const errorMessage = errors[item.id];
						const diagnosticsMessage = diagnostics[item.id];

						const repairKey = item.repair?.labelKey ?? "convert_and_import";
						const rawRepairLabel = t(`${ns}.${repairKey}`);
						const repairLabel =
							rawRepairLabel !== `${ns}.${repairKey}`
								? rawRepairLabel
								: repairKey === "convert_and_import"
									? t("editor.dialogs.media_admission.convert_and_import") !==
										"editor.dialogs.media_admission.convert_and_import"
										? t("editor.dialogs.media_admission.convert_and_import")
										: "Convert and Import"
									: repairKey;

						const rawConvertingLabel = t(`${ns}.converting`);
						const convertingLabel =
							rawConvertingLabel !== `${ns}.converting`
								? rawConvertingLabel
								: t("editor.dialogs.media_admission.converting") !==
										"editor.dialogs.media_admission.converting"
									? t("editor.dialogs.media_admission.converting")
									: "Converting...";

						const rawRetryLabel = t(`${ns}.retry`);
						const retryLabel =
							rawRetryLabel !== `${ns}.retry`
								? rawRetryLabel
								: t("editor.dialogs.media_admission.retry") !==
										"editor.dialogs.media_admission.retry"
									? t("editor.dialogs.media_admission.retry")
									: "Retry";

						const rawDiagnosticsLabel = t(`${ns}.diagnostics`);
						const diagnosticsLabel =
							rawDiagnosticsLabel !== `${ns}.diagnostics`
								? rawDiagnosticsLabel
								: t("editor.dialogs.media_admission.diagnostics") !==
										"editor.dialogs.media_admission.diagnostics"
									? t("editor.dialogs.media_admission.diagnostics")
									: "Diagnostics";
						return (
							<div
								key={item.id}
								className="flex flex-col gap-2.5 rounded-lg border border-border bg-card p-4 text-card-foreground shadow-sm"
							>
								<div className="flex items-start justify-between gap-2">
									<div className="flex flex-col">
										<span className="font-medium text-foreground break-all">
											{item.fileName}
										</span>
										{item.sourcePath && item.sourcePath !== item.fileName && (
											<span className="text-xs text-muted-foreground break-all">
												{item.sourcePath}
											</span>
										)}
									</div>
									<span
										className={`inline-flex shrink-0 items-center rounded-full px-2.5 py-0.5 text-xs font-medium ${
											item.status === "transfer-required"
												? "bg-amber-500/15 text-amber-600 dark:text-amber-400"
												: "bg-destructive/15 text-destructive"
										}`}
									>
										{item.status === "transfer-required"
											? transferStatusLabel
											: invalidStatusLabel}
									</span>
								</div>

								{(item.detectedVersion || item.supportedVersion) && (
									<div className="grid grid-cols-2 gap-2 rounded bg-muted/50 p-2 text-xs">
										<div>
											<span className="text-muted-foreground">
												{detectedLabel}{" "}
											</span>
											<span className="font-mono font-medium text-foreground">
												{item.detectedVersion || unknownVersion}
											</span>
										</div>
										<div>
											<span className="text-muted-foreground">
												{supportedLabel}{" "}
											</span>
											<span className="font-mono font-medium text-foreground">
												{item.supportedVersion || unknownVersion}
											</span>
										</div>
									</div>
								)}

								{item.cause && (
									<p className="text-xs text-muted-foreground leading-relaxed">
										{item.cause}
									</p>
								)}

								{item.command && (
									<div className="mt-1 flex flex-col gap-1.5">
										<div className="flex items-center justify-between">
											<span className="text-xs font-medium text-foreground">
												{commandLabel}
											</span>
											<Button
												type="button"
												variant="outline"
												size="sm"
												className="h-7 px-2.5 text-xs"
												onClick={() =>
													item.command && handleCopy(item.id, item.command)
												}
											>
												{copiedId === item.id ? (
													<Check className="mr-1.5 size-3.5 text-emerald-500" />
												) : (
													<Copy className="mr-1.5 size-3.5" />
												)}
												{copyErrorId === item.id
													? copyFailedText
													: copiedId === item.id
														? copiedText
														: copyCmdText}
											</Button>
										</div>
										<pre className="overflow-x-auto rounded border border-border/80 bg-muted p-2 font-mono text-xs text-foreground select-all">
											<code>{item.command}</code>
										</pre>
									</div>
								)}

								{explanation && (
									<p className="text-[11px] text-muted-foreground/80 leading-normal">
										{explanation}
									</p>
								)}
								{errorMessage && (
									<div
										role="alert"
										aria-live="assertive"
										className="flex items-start gap-2 rounded border border-destructive/20 bg-destructive/10 p-2.5 text-xs text-destructive"
									>
										<AlertCircle className="mt-0.5 size-3.5 shrink-0" />
										<span>{errorMessage}</span>
									</div>
								)}

								{diagnosticsMessage && (
									<div className="flex flex-col gap-1">
										<span className="text-[11px] font-medium text-muted-foreground">
											{diagnosticsLabel}
										</span>
										<pre className="max-h-24 overflow-x-auto rounded border border-border/80 bg-muted p-2 font-mono text-[11px] text-foreground select-all">
											<code>{diagnosticsMessage}</code>
										</pre>
									</div>
								)}

								{item.repair && (
									<div className="mt-1 flex items-center justify-end">
										<Button
											type="button"
											size="sm"
											disabled={isBusy}
											aria-busy={isBusy}
											className="h-7 px-3 text-xs font-medium"
											onClick={() => executeMediaRepair({ item, editor })}
										>
											{isBusy && (
												<Loader2 className="mr-1.5 size-3.5 animate-spin" />
											)}
											{isBusy
												? convertingLabel
												: errorMessage
													? retryLabel
													: repairLabel}
										</Button>
									</div>
								)}
							</div>
						);
					})}
				</DialogBody>

				<DialogFooter className="flex items-center justify-between border-t border-border p-4 px-6">
					<Button type="button" variant="outline" onClick={close}>
						{t(`${namespace}.close`)}
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}
