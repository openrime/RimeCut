import type { Mask, MaskDefaultContext, MaskType } from "@/lib/masks/types";
import { masksRegistry } from "./registry";
import { generateUUID } from "@/utils/id";
import { registerBuiltinMasks } from "./builtin/definitions";
import { freeformMaskDefinition } from "./freeform/definition";
import { pixelMaskDefinition } from "./pixelmask/definition";
import { SquareIcon, AiMagicIcon } from "@hugeicons/core-free-icons";

export { masksRegistry } from "./registry";

export { appendMask } from "./append-mask";

export function registerDefaultMasks(): void {
	registerBuiltinMasks();
	if (!masksRegistry.has("freeform")) {
		masksRegistry.registerMask({
			definition: freeformMaskDefinition,
			icon: { icon: SquareIcon },
		});
	}
	if (!masksRegistry.has("pixelmask")) {
		masksRegistry.registerMask({
			definition: pixelMaskDefinition,
			icon: { icon: AiMagicIcon },
		});
	}
}

export function buildDefaultMaskInstance({
	maskType,
	elementSize,
}: {
	maskType: MaskType;
	elementSize?: { width: number; height: number };
}): Mask {
	const definition = masksRegistry.get(maskType);
	const context: MaskDefaultContext = { elementSize };
	return { ...definition.buildDefault(context), id: generateUUID() } as Mask;
}
