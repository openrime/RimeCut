import { useT } from "@/lib/i18n";

export function EditorRouteLoading() {
	const t = useT("editor");
	const label = t("loading.editor");

	return (
		<div className="bg-background flex h-screen w-screen items-center justify-center">
			<div
				role="status"
				className="text-muted-foreground flex flex-col items-center gap-4 text-sm"
			>
				<span
					aria-hidden="true"
					className="size-8 animate-spin rounded-full border-2 border-current border-r-transparent"
				/>
				<span>
					{label === "editor.loading.editor" ? "Loading editor..." : label}
				</span>
			</div>
		</div>
	);
}
