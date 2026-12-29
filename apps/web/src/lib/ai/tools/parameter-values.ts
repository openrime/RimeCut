import type { ParamDefinition, ParamValue } from "@/lib/params";
import { parseColorToLinearRgba } from "@/lib/params";

export function validateParameterValues(
	definitions: readonly ParamDefinition[],
	input: unknown,
): Record<string, ParamValue> {
	if (!input || typeof input !== "object" || Array.isArray(input))
		throw new Error("params must be an object.");
	const result: Record<string, ParamValue> = {};
	for (const [key, value] of Object.entries(input)) {
		const definition = definitions.find((entry) => entry.key === key);
		if (!definition) throw new Error(`Unavailable parameter: ${key}`);
		if (definition.type === "number") {
			if (
				typeof value !== "number" ||
				!Number.isFinite(value) ||
				(definition.min !== undefined && value < definition.min) ||
				(definition.max !== undefined && value > definition.max)
			)
				throw new Error(`Parameter ${key} is outside its numeric range.`);
		} else if (definition.type === "boolean") {
			if (typeof value !== "boolean")
				throw new Error(`${key} requires a boolean.`);
		} else {
			if (typeof value !== "string")
				throw new Error(`${key} requires a string.`);
			if (
				definition.type === "select" &&
				!definition.options.some((option) => option.value === value)
			)
				throw new Error(`Unavailable option for ${key}.`);
			if (
				definition.type === "color" &&
				!parseColorToLinearRgba({ color: value })
			)
				throw new Error(`Invalid color for ${key}.`);
		}
		result[key] = value as ParamValue;
	}
	return result;
}
