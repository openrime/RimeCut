/**
 * Shared action guard for host operations that must not interleave with user
 * editing (currently online panorama calibration and preview capture). The core
 * task owns its lease; every other interaction entry point checks the shared
 * counter.
 *
 * The editor mutates through pointer gestures and shortcuts that do not all
 * pass through `invokeAction` or a manager command gateway, so a lease alone
 * cannot stop a timeline drag. The capture-phase guard is therefore the
 * mutation boundary. It only blocks events that can author state; view-only
 * wheel/touch scrolling stays responsive, and the owning operation can opt a
 * control out with `data-editor-operation-lock-allow` (for example cancel).
 */
let leases = 0;
const blockedEvents = [
	"pointerdown",
	"pointerup",
	"click",
	"dblclick",
	"contextmenu",
	"keydown",
	"keyup",
	"beforeinput",
	"input",
	"change",
	"dragstart",
	"dragover",
	"drop",
	"touchstart",
] as const;

function blockEditorInteraction(event: Event): void {
	const target = event.target;
	if (
		target instanceof Element &&
		target.closest("[data-editor-operation-lock-allow]")
	)
		return;
	event.preventDefault();
	event.stopImmediatePropagation();
}

export function isEditorOperationLocked(): boolean {
	return leases > 0;
}
export function acquireEditorOperationLock(): () => void {
	leases++;
	if (leases === 1 && typeof window !== "undefined") {
		for (const name of blockedEvents)
			window.addEventListener(name, blockEditorInteraction, {
				capture: true,
				passive: false,
			});
	}
	let released = false;
	return () => {
		if (released) return;
		released = true;
		leases--;
		if (leases === 0 && typeof window !== "undefined") {
			for (const name of blockedEvents)
				window.removeEventListener(name, blockEditorInteraction, true);
		}
	};
}
