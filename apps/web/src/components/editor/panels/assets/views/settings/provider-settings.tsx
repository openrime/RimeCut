"use client";

import { Button } from "@/components/ui/button";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/ui/select";
import { useEditor } from "@/hooks/use-editor";
import { capabilityRegistry } from "@/lib/plugins/capability-registry";
import {
	resolveProviderSelection,
	updateProjectProviderSelection,
} from "@/lib/plugins/provider-selection";
import { usePreferencesStore } from "@/stores/preferences-store";

import { useT } from "@/lib/i18n";

const AUTO = "__auto__";
const PROFILE = "__profile__";

export function ProviderSettings() {
	const t = useT("editor.panels");
	const editor = useEditor();
	const activeProject = useEditor((core) => core.project.getActive());
	const profileSelections = usePreferencesStore(
		(state) => state.providerSelections,
	);
	const setProfileSelection = usePreferencesStore(
		(state) => state.setProviderSelection,
	);
	const clearProfileSelections = usePreferencesStore(
		(state) => state.clearProviderSelections,
	);
	const projectSelections = activeProject.providers ?? {};
	const capabilities = capabilityRegistry.listCapabilities();

	const setProjectSelection = (
		capability: string,
		providerId: string | null,
	) => {
		const providers = updateProjectProviderSelection({
			providers: projectSelections,
			capability,
			providerId,
		});
		editor.project.updateProviderSelections(providers);
	};

	if (capabilities.length === 0) {
		return (
			<div className="p-4 text-xs text-muted-foreground">
				{t("assets.settings.providers.none")}
			</div>
		);
	}

	return (
		<div className="flex flex-col gap-3 p-3">
			<div className="flex items-start justify-between gap-3">
				<p className="text-xs text-muted-foreground">
					{t("assets.settings.providers.description")}
				</p>
				<Button variant="outline" size="sm" onClick={clearProfileSelections}>
					{t("assets.settings.providers.reset_profile")}
				</Button>
			</div>
			{capabilities.map(({ capability, providers }) => {
				const projectValue =
					projectSelections[capability]?.providerId ?? PROFILE;
				const profileValue = profileSelections[capability] ?? AUTO;
				const active = resolveProviderSelection({
					capability,
					project: projectSelections,
					profile: profileSelections,
				});
				return (
					<section key={capability} className="rounded-md border p-3">
						<div className="mb-3 flex items-start justify-between gap-3">
							<div className="min-w-0">
								<h3 className="truncate font-mono text-xs font-medium">
									{capability}
								</h3>
								<p className="mt-1 text-[11px] text-muted-foreground">
									{t("assets.settings.providers.active", {
										value:
											active ??
											providers[0] ??
											t("assets.settings.providers.unavailable"),
									})}
								</p>
							</div>
							{providers.length === 0 && (
								<span className="rounded border border-destructive/30 bg-destructive/10 px-2 py-1 text-[10px] font-medium text-destructive">
									{t("assets.settings.providers.unavailable")}
								</span>
							)}
						</div>
						<div className="grid grid-cols-[5rem_1fr] items-center gap-2 text-xs">
							<label htmlFor={`profile-${capability}`}>
								{t("assets.settings.providers.profile")}
							</label>
							<Select
								value={profileValue}
								disabled={providers.length === 0}
								onValueChange={(value) =>
									setProfileSelection(capability, value === AUTO ? null : value)
								}
							>
								<SelectTrigger id={`profile-${capability}`}>
									<SelectValue />
								</SelectTrigger>
								<SelectContent>
									<SelectItem value={AUTO}>
										{t("assets.settings.providers.auto")}
									</SelectItem>
									{providers.map((providerId) => (
										<SelectItem key={providerId} value={providerId}>
											{providerId}
										</SelectItem>
									))}
								</SelectContent>
							</Select>
							<label htmlFor={`project-${capability}`}>
								{t("assets.settings.providers.project")}
							</label>
							<Select
								value={projectValue}
								disabled={providers.length === 0}
								onValueChange={(value) =>
									setProjectSelection(
										capability,
										value === PROFILE ? null : value,
									)
								}
							>
								<SelectTrigger id={`project-${capability}`}>
									<SelectValue />
								</SelectTrigger>
								<SelectContent>
									<SelectItem value={PROFILE}>
										{t("assets.settings.providers.use_profile")}
									</SelectItem>
									{providers.map((providerId) => (
										<SelectItem key={providerId} value={providerId}>
											{providerId}
										</SelectItem>
									))}
								</SelectContent>
							</Select>
						</div>
					</section>
				);
			})}
		</div>
	);
}
