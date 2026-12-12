"use client";

import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogHeader,
	DialogTitle,
} from "@/components/ui/dialog";
import { useEditor } from "@/hooks/use-editor";
import { useT } from "@/lib/i18n";
import { Loader2 } from "lucide-react";

export function MigrationDialog() {
	const editor = useEditor();
	const migrationState = editor.project.getMigrationState();
	const t = useT("editor.dialogs");

	if (!migrationState.isMigrating) return null;

	const title = migrationState.projectName
		? t("migration.title_single")
		: t("migration.title_many");
	const description = migrationState.projectName
		? t("migration.description_single", {
				name: migrationState.projectName,
				from: migrationState.fromVersion,
				to: migrationState.toVersion,
			})
		: t("migration.description_many", {
				from: migrationState.fromVersion,
				to: migrationState.toVersion,
			});

	return (
		<Dialog open={true}>
			<DialogContent
				className="sm:max-w-md"
				onPointerDownOutside={(event) => event.preventDefault()}
				onEscapeKeyDown={(event) => event.preventDefault()}
			>
				<DialogHeader>
					<DialogTitle>{title}</DialogTitle>
					<DialogDescription>{description}</DialogDescription>
				</DialogHeader>

				<div className="flex items-center justify-center py-4">
					<Loader2 className="text-muted-foreground size-8 animate-spin" />
				</div>
			</DialogContent>
		</Dialog>
	);
}
