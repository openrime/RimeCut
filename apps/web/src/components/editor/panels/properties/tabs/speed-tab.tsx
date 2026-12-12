import { KeyframeToggle } from "../components/keyframe-toggle";
import { useKeyframedRetimeProperty } from "../hooks/use-keyframed-retime-property";
import { useEditor } from "@/hooks/use-editor";
import { useElementPreview } from "@/hooks/use-element-preview";
import { NumberField } from "@/components/ui/number-field";
import { Switch } from "@/components/ui/switch";
import { Slider } from "@/components/ui/slider";
import {
	sliderPositionToSpeedRate,
	speedRateToSliderPosition,
} from "./speed-slider";
import { HugeiconsIcon } from "@hugeicons/react";
import { DashboardSpeed02Icon } from "@hugeicons/core-free-icons";
import {
	DEFAULT_RETIME_RATE,
	MIN_RETIME_RATE,
	MAX_RETIME_RATE,
	clampRetimeRate,
	canMaintainPitch,
} from "@/lib/retime/rate";
import type { AudioElement, VideoElement } from "@/lib/timeline";
import {
	Section,
	SectionContent,
	SectionField,
	SectionFields,
	SectionHeader,
	SectionTitle,
} from "@/components/section";
import { usePropertyDraft } from "../hooks/use-property-draft";
import {
	formatNumberForDisplay,
	getFractionDigitsForStep,
	snapToStep,
} from "@/utils/math";
import { useT } from "@/lib/i18n";

const SPEED_STEP = 0.01;
const SPEED_FRACTION_DIGITS = getFractionDigitsForStep({ step: SPEED_STEP });

function rateToDisplay({ rate }: { rate: number }): string {
	return formatNumberForDisplay({
		value: rate,
		fractionDigits: SPEED_FRACTION_DIGITS,
	});
}

function parseSpeedInput({ input }: { input: string }): number | null {
	const parsed = parseFloat(input);
	if (Number.isNaN(parsed)) return null;
	return clampRetimeRate({
		rate: snapToStep({ value: parsed, step: SPEED_STEP }),
	});
}

export function SpeedTab({
	element: committedElement,
	trackId,
}: {
	element: AudioElement | VideoElement;
	trackId: string;
}) {
	const editor = useEditor();
	const { renderElement: element } = useElementPreview({
		trackId,
		elementId: committedElement.id,
		fallback: committedElement,
	});
	const t = useT("editor.params");
	const panelT = useT("editor.panels");
	const label = panelT("properties.tab.speed");
	const speed = useKeyframedRetimeProperty({ element, trackId });
	const rate = speed.rate;
	const isPitchPreserveAvailable =
		element.retime?.mode === "curve" || canMaintainPitch({ rate });
	const maintainPitch = element.retime?.maintainPitch ?? false;

	const commitRetime = ({
		maintainPitch: nextMaintainPitch,
	}: {
		maintainPitch: boolean;
	}) => {
		void editor.timeline
			.editAnimationIntents({
				edits: [
					{
						kind: "retime",
						action: "set-pitch",
						trackId,
						elementId: element.id,
						maintainPitch: nextMaintainPitch,
					},
				],
			})
			.catch((error) => console.error("Timeline mutation failed:", error));
	};

	const speedDraft = usePropertyDraft({
		displayValue: rateToDisplay({ rate }),
		parse: (input) => parseSpeedInput({ input }),
		onPreview: speed.onPreview,
		onCommit: speed.onCommit,
	});

	return (
		<Section collapsible sectionKey={`${element.id}:speed`}>
			<SectionHeader>
				<SectionTitle>{label}</SectionTitle>
			</SectionHeader>
			<SectionContent>
				<SectionFields>
					<SectionField
						label={label}
						beforeLabel={
							<KeyframeToggle
								isActive={speed.isKeyframedAtTime}
								isDisabled={!speed.isPlayheadWithinElementRange}
								title={t("editor.params.keyframe.toggle_hint", { label })}
								onToggle={speed.toggleKeyframe}
							/>
						}
					>
						<Slider
							aria-label={label}
							min={0}
							max={100}
							step={0.01}
							value={[speedRateToSliderPosition(rate)]}
							disabled={
								element.retime?.mode === "curve" &&
								!speed.isPlayheadWithinElementRange
							}
							onValueChange={([position]) =>
								speedDraft.scrubTo(sliderPositionToSpeedRate(position))
							}
							onValueCommit={speedDraft.commitScrub}
							onKeyDown={(event) => {
								let nextRate: number;
								switch (event.key) {
									case "ArrowRight":
									case "ArrowUp":
										nextRate = rate + SPEED_STEP;
										break;
									case "ArrowLeft":
									case "ArrowDown":
										nextRate = rate - SPEED_STEP;
										break;
									case "PageUp":
										nextRate = rate + 0.1;
										break;
									case "PageDown":
										nextRate = rate - 0.1;
										break;
									case "Home":
										nextRate = MIN_RETIME_RATE;
										break;
									case "End":
										nextRate = MAX_RETIME_RATE;
										break;
									default:
										return;
								}
								event.preventDefault();
								speedDraft.scrubTo(nextRate);
								speedDraft.commitScrub();
							}}
						/>
						<div
							className="relative h-4 text-xs text-muted-foreground tabular-nums"
							aria-hidden="true"
						>
							<span className="absolute left-0">0.01x</span>
							<span className="absolute left-[70%] -translate-x-1/2">1x</span>
							<span className="absolute right-0">5x</span>
						</div>
						<NumberField
							icon={<HugeiconsIcon icon={DashboardSpeed02Icon} />}
							value={speedDraft.displayValue}
							suffix="x"
							scrubRanges={[
								{ from: 0.01, to: 1, pixelsPerUnit: 160 },
								{ from: 1, to: 5, pixelsPerUnit: 48 },
							]}
							scrubClamp={{ min: MIN_RETIME_RATE, max: MAX_RETIME_RATE }}
							onFocus={speedDraft.onFocus}
							onChange={speedDraft.onChange}
							onBlur={speedDraft.onBlur}
							onScrub={speedDraft.scrubTo}
							onScrubEnd={speedDraft.commitScrub}
							onReset={() => {
								speed.onPreview(DEFAULT_RETIME_RATE);
								speed.onCommit();
							}}
							isDefault={rate === DEFAULT_RETIME_RATE}
						/>
					</SectionField>
					<div className="flex items-center justify-between">
						<span className="text-sm">
							{panelT("properties.speed.maintain_pitch")}
						</span>
						<Switch
							aria-label={panelT("properties.speed.maintain_pitch")}
							checked={maintainPitch}
							disabled={!isPitchPreserveAvailable}
							onCheckedChange={(checked) =>
								commitRetime({ maintainPitch: checked })
							}
						/>
					</div>
				</SectionFields>
			</SectionContent>
		</Section>
	);
}
