/**
 * Format `date` in the given locale using `Intl.DateTimeFormat`. Callers
 * source `locale` from `useLocale()` (React) or `getT()` (imperative) so
 * the string always tracks the UI language.
 */
export function formatDate({ date, locale }: { date: Date; locale: string }): string {
	return date.toLocaleDateString(locale, {
		month: "short",
		day: "numeric",
		year: "numeric",
	});
}
