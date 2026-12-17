"use client";

import {
	Dialog,
	DialogBody,
	DialogContent,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { useT } from "@/lib/i18n";

interface License {
	name: string;
	url: string;
	license: string;
}

const LICENSES: License[] = [
	{
		name: "Chonky2",
		url: "https://github.com/owlpro/chonky2",
		license: "MIT",
	},
	{
		name: "@mediabunny/prores",
		url: "https://github.com/Vanilagy/mediabunny/tree/main/packages/prores",
		license: "MPL-2.0",
	},
	{
		name: "TurboRes",
		url: "https://github.com/Vanilagy/turbores",
		license: "MPL-2.0",
	},
	{
		name: "OpenCut",
		url: "https://github.com/OpenCut-app/OpenCut",
		license: "MIT",
	},
	{
		name: "gpmf-parser",
		url: "https://github.com/gopro/gpmf-parser",
		license: "Apache-2.0 / BSD-2-Clause",
	},
	{
		name: "telemetry-parser",
		url: "https://github.com/AdrianEddy/telemetry-parser",
		license: "Apache-2.0 / MIT",
	},
	{
		name: "gl-transitions",
		url: "https://github.com/gl-transitions/gl-transitions",
		license: "MIT",
	},
	{
		name: "ISF-Files",
		url: "https://github.com/vidvox/ISF-FILES",
		license: "MIT",
	},
	{
		name: "lens_profiles",
		url: "https://github.com/gyroflow/lens_profiles",
		license: "CC0-1.0 license",
	},
];

export function OpenSourceDialog({
	isOpen,
	onOpenChange,
}: {
	isOpen: boolean;
	onOpenChange: (open: boolean) => void;
}) {
	const t = useT("editor.dialogs");
	const tc = useT("common");
	return (
		<Dialog open={isOpen} onOpenChange={onOpenChange}>
			<DialogContent
				className="flex max-h-[80vh] max-w-lg flex-col p-0"
				onOpenAutoFocus={(e) => e.preventDefault()}
				aria-describedby={undefined}
			>
				<DialogHeader>
					<DialogTitle>{t("open_source.title")}</DialogTitle>
				</DialogHeader>

				<DialogBody className="scrollbar-thin grow overflow-y-auto">
					<p className="text-sm text-muted-foreground mb-3">
						{t("open_source.intro")}
					</p>
					<div className="flex flex-col gap-2">
						{LICENSES.map((lib) => (
							<div
								key={lib.name}
								className="rounded-md border border-border bg-muted/30 px-3 py-2 flex items-center justify-between"
							>
								<div className="flex flex-col gap-0.5">
									<a
										href={lib.url}
										target="_blank"
										rel="noopener noreferrer"
										className="text-sm font-medium text-primary hover:text-primary/80 underline"
									>
										{lib.name}
									</a>
									<span className="text-xs text-muted-foreground">
										{lib.license}
									</span>
								</div>
							</div>
						))}
					</div>
				</DialogBody>

				<DialogFooter>
					<Button variant="outline" onClick={() => onOpenChange(false)}>
						{tc("actions.close")}
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}
