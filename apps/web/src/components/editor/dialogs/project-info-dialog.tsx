import {
	Dialog,
	DialogBody,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/ui/dialog";
import type { TProjectMetadata } from "@/lib/project/types";
import { formatDate } from "@/utils/date";
import { useLocale, useT } from "@/lib/i18n";
import { formatTimecodeSafe, mediaTimeToSeconds } from "@/lib/wasm";
import { Button } from "@/components/ui/button";

function InfoRow({
	label,
	value,
}: {
	label: string;
	value: string | React.ReactNode;
}) {
	return (
		<div className="flex justify-between items-center py-0 last:pb-0">
			<span className="text-muted-foreground text-sm">{label}</span>
			<span className="text-sm font-medium">{value}</span>
		</div>
	);
}

export function ProjectInfoDialog({
	isOpen,
	onOpenChange,
	project,
}: {
	isOpen: boolean;
	onOpenChange: (open: boolean) => void;
	project: TProjectMetadata;
}) {
	const locale = useLocale();
	const t = useT("editor.dialogs");
	const tc = useT("common");
	const durationSeconds = mediaTimeToSeconds({ time: project.duration });
	const durationFormatted =
		project.duration > 0
			? formatTimecodeSafe({
					time: project.duration,
					format: durationSeconds >= 3600 ? "HH:MM:SS" : "MM:SS",
				})
			: "0:00";

	return (
		<Dialog open={isOpen} onOpenChange={onOpenChange}>
			<DialogContent onOpenAutoFocus={(event) => event.preventDefault()}>
				<DialogHeader>
					<DialogTitle className="truncate max-w-[350px]">
						{project.name}
					</DialogTitle>
					<DialogDescription className="sr-only">
						Project metadata and timing information.
					</DialogDescription>
				</DialogHeader>

				<DialogBody className="flex flex-col">
					<InfoRow
						label={t("project_info.duration")}
						value={durationFormatted}
					/>
					<InfoRow
						label={t("project_info.created")}
						value={formatDate({ date: project.createdAt, locale })}
					/>
					<InfoRow
						label={t("project_info.modified")}
						value={formatDate({ date: project.updatedAt, locale })}
					/>
					<InfoRow
						label={t("project_info.project_id")}
						value={
							<code className="text-xs bg-muted px-1.5 py-0.5 rounded">
								{project.id.slice(0, 8)}
							</code>
						}
					/>
				</DialogBody>
				<DialogFooter>
					<Button variant="outline" onClick={() => onOpenChange(false)}>
						{tc("actions.close")}
					</Button>
					<Button onClick={() => onOpenChange(false)}>
						{t("project_info.done")}
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}
