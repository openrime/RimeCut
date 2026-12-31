import type { useT } from "@/lib/i18n";
import type { preparationTicks } from "./panels/timeline/clip-status-layout";
export function PreparationNotice({
	pending,
	t,
	ticksPerSecond,
}: {
	ticksPerSecond: number;
	pending: ReturnType<typeof preparationTicks> | "error";
	t: ReturnType<typeof useT>;
}) {
	const seconds = (ticks: number) =>
		Math.ceil((ticks * 10) / ticksPerSecond) / 10;
	return (
		<>
			<p>
				{pending === "error"
					? t("export.check_failed")
					: t("export.incomplete", {
							seconds: seconds(
								pending.pending + pending.unsupported + pending.failed,
							),
						})}
			</p>
			{pending !== "error" && (
				<ul>
					{(["failed", "unsupported", "pending"] as const).map(
						(state) =>
							pending[state] > 0 && (
								<li key={state}>
									{t(`export.band_${state}` as const)} ·{" "}
									{seconds(pending[state])} s
								</li>
							),
					)}
				</ul>
			)}
		</>
	);
}
