"use client";

import { Button } from "@/components/ui/button";
import {
	Dialog,
	DialogBody,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/ui/dialog";
import { useStoragePersistence } from "@/hooks/use-storage-persistence";
import { useT } from "@/lib/i18n";

export function StoragePersistenceDialog() {
	const { showDialog, onConfirm, onDismiss } = useStoragePersistence();
	const t = useT("editor.dialogs");

	return (
		<Dialog open={showDialog} onOpenChange={(open) => !open && onDismiss()}>
			<DialogContent className="sm:max-w-md">
				<DialogHeader>
					<DialogTitle>{t("storage.title")}</DialogTitle>
					<DialogDescription className="sr-only">
						Choose whether RimeCut may persist project data locally.
					</DialogDescription>
				</DialogHeader>
				<DialogBody>
					<p className="text-base text-muted-foreground">
						{t("storage.body1")}
					</p>
					<p className="text-base text-muted-foreground">
						{t("storage.body2")}
					</p>
				</DialogBody>
				<DialogFooter>
					<Button variant="outline" onClick={onDismiss}>
						{t("storage.not_now")}
					</Button>
					<Button onClick={onConfirm}>{t("storage.allow")}</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}
