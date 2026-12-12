"use client";

import { useState } from "react";
import { toast } from "sonner";
import { useEditor } from "@/hooks/use-editor";
import { useT } from "@/lib/i18n";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
	Dialog,
	DialogBody,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";

export function ProjectFileExportDialog({
	open,
	onOpenChange,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
}) {
	const editor = useEditor();
	const t = useT("common");
	const [includeLocators, setIncludeLocators] = useState(true);
	const [busy, setBusy] = useState(false);

	const exportProject = async () => {
		setBusy(true);
		try {
			await editor.project.exportProjectFile(includeLocators);
			onOpenChange(false);
		} catch (error) {
			toast.error(error instanceof Error ? error.message : String(error));
		} finally {
			setBusy(false);
		}
	};

	return (
		<>
			<Dialog open={open} onOpenChange={onOpenChange}>
				<DialogContent
					data-testid="project-export-dialog"
					className="sm:max-w-[480px]"
				>
					<DialogHeader className="pr-14">
						<DialogTitle className="text-base leading-6">
							{t("project_file.export_button")}
						</DialogTitle>
						<DialogDescription className="text-sm leading-6">
							{t("project_file.description")}
						</DialogDescription>
					</DialogHeader>
					<DialogBody>
						<div className="grid grid-cols-[1rem_minmax(0,1fr)] items-start gap-x-3 gap-y-2">
							<Checkbox
								id="project-file-export-locators"
								data-testid="project-export-include-locators"
								className="mt-1"
								checked={includeLocators}
								onCheckedChange={(checked) =>
									setIncludeLocators(checked === true)
								}
							/>
							<Label
								htmlFor="project-file-export-locators"
								className="text-sm leading-6"
							>
								{t("project_file.locators")}
							</Label>
							<p className="col-start-2 text-xs leading-5 text-muted-foreground">
								{t("project_file.privacy")}
							</p>
						</div>
					</DialogBody>
					<DialogFooter className="flex-row justify-end py-4">
						<Button
							data-testid="project-export-confirm"
							disabled={busy}
							onClick={exportProject}
						>
							{t("project_file.save")}
						</Button>
					</DialogFooter>
				</DialogContent>
			</Dialog>
		</>
	);
}
