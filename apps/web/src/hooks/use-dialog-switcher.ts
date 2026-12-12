import { useCallback, useState } from "react";

/**
 * Manages "at most one dialog open at a time" state for a set of named dialogs.
 *
 * Instead of maintaining a discriminated-union `useState` and repeating the
 * `onOpenChange={(open) => setOpenDialog(open ? "x" : null)}` closure at every
 * dialog site, hoist the pattern:
 *
 *   const dialogs = useDialogSwitcher<"rename" | "delete">();
 *   dialogs.open("rename");
 *   <RenameDialog isOpen={dialogs.isOpen("rename")} onOpenChange={dialogs.onOpenChange("rename")} />
 *
 * `onOpenChange(key)` is memoized per-key across renders so it can be passed to
 * memoized dialog children without invalidating them.
 */
export function useDialogSwitcher<K extends string>() {
	const [active, setActive] = useState<K | null>(null);

	const open = useCallback((key: K) => setActive(key), []);
	const close = useCallback(() => setActive(null), []);
	const isOpen = useCallback((key: K) => active === key, [active]);

	const onOpenChange = useCallback(
		(key: K) => (isNowOpen: boolean) => setActive(isNowOpen ? key : null),
		[],
	);

	return { active, open, close, isOpen, onOpenChange };
}
