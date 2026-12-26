import { useEditor } from "@/hooks/use-editor";
import { useT } from "@/lib/i18n";
import { Switch } from "@/components/ui/switch";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/ui/select";
import { NumberField } from "@/components/ui/number-field";
import {
	Section,
	SectionContent,
	SectionField,
	SectionFields,
	SectionHeader,
	SectionTitle,
} from "@/components/section";
import type { TextElement } from "@/lib/timeline";
import {
	type TextAnimationConfig,
	type TextAnimationType,
	type TextAnimationExitType,
	type TextAnimationUnit,
	TEXT_ANIMATION_PRESETS,
	EASE_OUT,
} from "@/lib/animation/text-animation";

function defaultEntrance(): NonNullable<TextAnimationConfig["entrance"]> {
	return {
		type: "fade-per-char",
		duration: 12000,
		stagger: 1200,
		unit: "character",
		easing: EASE_OUT,
	};
}

function defaultExit(): NonNullable<TextAnimationConfig["exit"]> {
	return {
		type: "fade-out",
		duration: 12000,
		stagger: 1200,
		unit: "character",
		easing: EASE_OUT,
	};
}

const ENTRANCE_TYPES: { value: TextAnimationType; label: string }[] = [
	{ value: "typewriter", label: "Typewriter" },
	{ value: "fade-per-char", label: "Fade In" },
	{ value: "bounce-in", label: "Bounce In" },
	{ value: "slide-up", label: "Slide Up" },
	{ value: "wave", label: "Wave" },
];

const EXIT_TYPES: { value: TextAnimationExitType; label: string }[] = [
	{ value: "fade-out", label: "Fade Out" },
	{ value: "dissolve", label: "Dissolve" },
	{ value: "slide-down", label: "Slide Down" },
];

const UNIT_OPTIONS: { value: TextAnimationUnit; labelKey: string }[] = [
	{ value: "character", labelKey: "properties.text_animation.unit_character" },
	{ value: "word", labelKey: "properties.text_animation.unit_word" },
	{ value: "line", labelKey: "properties.text_animation.unit_line" },
];

const TICKS_TO_MS = 1000 / 120000;
const MS_TO_TICKS = 120000 / 1000;

function ticksToMs(ticks: number): number {
	return Math.round(ticks * TICKS_TO_MS);
}

function msToTicks(ms: number): number {
	return Math.round(ms * MS_TO_TICKS);
}

export function TextAnimationTab({
	element,
	trackId,
}: {
	element: TextElement;
	trackId: string;
}) {
	const t = useT("editor.panels");
	const editor = useEditor();
	const config = element.textAnimation;
	const hasEntrance = !!config?.entrance;
	const hasExit = !!config?.exit;

	const updateConfig = (next: TextAnimationConfig | undefined) => {
		void editor.timeline
			.editElement({
				trackId,
				elementId: element.id,
				intent: {
					action: "set-text-animation",
					config: next && (next.entrance || next.exit) ? next : null,
				},
			})
			.catch((error) => console.error("Timeline mutation failed:", error));
	};

	const updateEntrance = (
		patch: Partial<NonNullable<TextAnimationConfig["entrance"]>>,
	) => {
		const current = config?.entrance ?? defaultEntrance();
		updateConfig({
			...config,
			entrance: { ...current, ...patch },
		});
	};

	const updateExit = (
		patch: Partial<NonNullable<TextAnimationConfig["exit"]>>,
	) => {
		const current = config?.exit ?? defaultExit();
		updateConfig({
			...config,
			exit: { ...current, ...patch },
		});
	};

	return (
		<div className="flex flex-col gap-0">
			{/* Presets */}
			<Section collapsible sectionKey={`${element.id}:text-anim-presets`}>
				<SectionHeader>
					<SectionTitle>{t("properties.text_animation.presets")}</SectionTitle>
				</SectionHeader>
				<SectionContent>
					<div className="grid grid-cols-3 gap-1.5">
						<button
							type="button"
							className={`rounded px-2 py-1.5 text-xs transition-colors ${
								!config
									? "bg-accent text-accent-foreground"
									: "bg-muted/50 hover:bg-muted"
							}`}
							onClick={() => updateConfig(undefined)}
						>
							{t("properties.text_animation.none")}
						</button>
						{TEXT_ANIMATION_PRESETS.map((preset) => (
							<button
								type="button"
								key={preset.id}
								className={`rounded px-2 py-1.5 text-xs transition-colors ${
									config?.entrance?.type === preset.config.entrance?.type &&
									config?.entrance?.unit === preset.config.entrance?.unit
										? "bg-accent text-accent-foreground"
										: "bg-muted/50 hover:bg-muted"
								}`}
								onClick={() => updateConfig(preset.config)}
							>
								{preset.name}
							</button>
						))}
					</div>
				</SectionContent>
			</Section>

			{/* Entrance */}
			<Section collapsible sectionKey={`${element.id}:text-anim-entrance`}>
				<SectionHeader>
					<SectionTitle>{t("properties.text_animation.entrance")}</SectionTitle>
					<Switch
						checked={hasEntrance}
						onCheckedChange={(checked) => {
							if (checked) {
								updateConfig({
									...config,
									entrance: config?.entrance ?? defaultEntrance(),
								});
							} else {
								const { entrance: _, ...rest } = config ?? {};
								const hasAny = rest.exit;
								updateConfig(hasAny ? rest : undefined);
							}
						}}
					/>
				</SectionHeader>
				{hasEntrance && config?.entrance && (
					<SectionContent>
						<SectionFields>
							<SectionField label={t("properties.text_animation.type")}>
								<Select
									value={config.entrance.type}
									onValueChange={(v) =>
										updateEntrance({
											type: v as TextAnimationType,
										})
									}
								>
									<SelectTrigger className="h-7 text-xs">
										<SelectValue />
									</SelectTrigger>
									<SelectContent>
										{ENTRANCE_TYPES.map((item) => (
											<SelectItem key={item.value} value={item.value}>
												{item.label}
											</SelectItem>
										))}
									</SelectContent>
								</Select>
							</SectionField>
							<SectionField label={t("properties.text_animation.unit")}>
								<Select
									value={config.entrance.unit}
									onValueChange={(v) =>
										updateEntrance({
											unit: v as TextAnimationUnit,
										})
									}
								>
									<SelectTrigger className="h-7 text-xs">
										<SelectValue />
									</SelectTrigger>
									<SelectContent>
										{UNIT_OPTIONS.map((u) => (
											<SelectItem key={u.value} value={u.value}>
												{t(u.labelKey)}
											</SelectItem>
										))}
									</SelectContent>
								</Select>
							</SectionField>
							<SectionField label={t("properties.text_animation.duration")}>
								<NumberField
									value={String(ticksToMs(config.entrance.duration))}
									suffix="ms"
									onBlur={(e) => {
										const ms = parseInt(e.target.value, 10);
										if (!Number.isNaN(ms) && ms > 0) {
											updateEntrance({ duration: msToTicks(ms) });
										}
									}}
								/>
							</SectionField>
							<SectionField label={t("properties.text_animation.stagger")}>
								<NumberField
									value={String(ticksToMs(config.entrance.stagger))}
									suffix="ms"
									onBlur={(e) => {
										const ms = parseInt(e.target.value, 10);
										if (!Number.isNaN(ms) && ms >= 0) {
											updateEntrance({ stagger: msToTicks(ms) });
										}
									}}
								/>
							</SectionField>
						</SectionFields>
					</SectionContent>
				)}
			</Section>

			{/* Exit */}
			<Section collapsible sectionKey={`${element.id}:text-anim-exit`}>
				<SectionHeader>
					<SectionTitle>{t("properties.text_animation.exit")}</SectionTitle>
					<Switch
						checked={hasExit}
						onCheckedChange={(checked) => {
							if (checked) {
								updateConfig({
									...config,
									exit: config?.exit ?? defaultExit(),
								});
							} else {
								const { exit: _, ...rest } = config ?? {};
								const hasAny = rest.entrance;
								updateConfig(hasAny ? rest : undefined);
							}
						}}
					/>
				</SectionHeader>
				{hasExit && config?.exit && (
					<SectionContent>
						<SectionFields>
							<SectionField label={t("properties.text_animation.type")}>
								<Select
									value={config.exit.type}
									onValueChange={(v) =>
										updateExit({
											type: v as TextAnimationExitType,
										})
									}
								>
									<SelectTrigger className="h-7 text-xs">
										<SelectValue />
									</SelectTrigger>
									<SelectContent>
										{EXIT_TYPES.map((item) => (
											<SelectItem key={item.value} value={item.value}>
												{item.label}
											</SelectItem>
										))}
									</SelectContent>
								</Select>
							</SectionField>
							<SectionField label={t("properties.text_animation.unit")}>
								<Select
									value={config.exit.unit}
									onValueChange={(v) =>
										updateExit({
											unit: v as TextAnimationUnit,
										})
									}
								>
									<SelectTrigger className="h-7 text-xs">
										<SelectValue />
									</SelectTrigger>
									<SelectContent>
										{UNIT_OPTIONS.map((u) => (
											<SelectItem key={u.value} value={u.value}>
												{t(u.labelKey)}
											</SelectItem>
										))}
									</SelectContent>
								</Select>
							</SectionField>
							<SectionField label={t("properties.text_animation.duration")}>
								<NumberField
									value={String(ticksToMs(config.exit.duration))}
									suffix="ms"
									onBlur={(e) => {
										const ms = parseInt(e.target.value, 10);
										if (!Number.isNaN(ms) && ms > 0) {
											updateExit({ duration: msToTicks(ms) });
										}
									}}
								/>
							</SectionField>
							<SectionField label={t("properties.text_animation.stagger")}>
								<NumberField
									value={String(ticksToMs(config.exit.stagger))}
									suffix="ms"
									onBlur={(e) => {
										const ms = parseInt(e.target.value, 10);
										if (!Number.isNaN(ms) && ms >= 0) {
											updateExit({ stagger: msToTicks(ms) });
										}
									}}
								/>
							</SectionField>
						</SectionFields>
					</SectionContent>
				)}
			</Section>
		</div>
	);
}
