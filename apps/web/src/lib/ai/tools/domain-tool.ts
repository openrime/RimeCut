import type { AgentToolAnnotations } from "rimeagent";
import type { ToolContext } from "./tool-context";
import {
	EDIT_ANNOTATIONS,
	type HostAgentTool,
	type HostUndoCapability,
} from "./annotations";

export const stringArg = { type: "string", minLength: 1 };
export const numberArg = { type: "number" };
export const secondsArg = {
	type: "number",
	minimum: 0,
	description: "Seconds",
};
export const objectArg = { type: "object" };
export const booleanArg = { type: "boolean" };
export const enumArg = (...values: string[]) => ({
	type: "string",
	enum: values,
});

/** New tool entry points validate before calling host code, including direct calls. */
function validate(
	schema: Record<string, unknown>,
	value: unknown,
	path: string,
): void {
	if (schema.enum && !(schema.enum as unknown[]).includes(value))
		throw new Error(`Invalid ${path} option.`);
	if (schema.type === "object") {
		if (!value || typeof value !== "object" || Array.isArray(value))
			throw new Error(`${path} must be an object.`);
		const args = value as Record<string, unknown>;
		for (const key of (schema.required ?? []) as string[])
			if (args[key] === undefined)
				throw new Error(`${path}.${key} is required.`);
		const properties = schema.properties as
			| Record<string, Record<string, unknown>>
			| undefined;
		if (properties)
			for (const [key, entry] of Object.entries(args)) {
				if (!Object.hasOwn(properties, key))
					throw new Error(`Unknown ${path}.${key}.`);
				validate(properties[key], entry, `${path}.${key}`);
			}
	} else if (schema.type === "array") {
		if (!Array.isArray(value) || value.length > 1024)
			throw new Error(`${path} must be an array of at most 1024 entries.`);
		if (schema.items)
			for (const entry of value)
				validate(schema.items as Record<string, unknown>, entry, path);
	} else if (schema.type === "number") {
		if (
			typeof value !== "number" ||
			!Number.isFinite(value) ||
			(typeof schema.minimum === "number" && value < schema.minimum) ||
			(typeof schema.maximum === "number" && value > schema.maximum)
		)
			throw new Error(`${path} is outside its numeric range.`);
	} else if (schema.type === "string") {
		if (typeof value !== "string" || (schema.minLength && !value.trim()))
			throw new Error(`${path} must be a nonempty string.`);
	} else if (schema.type === "boolean" && typeof value !== "boolean")
		throw new Error(`${path} must be a boolean.`);
}

export function domainTool(
	name: string,
	description: string,
	properties: Record<string, unknown>,
	required: string[],
	execute: (args: Record<string, unknown>) => Promise<unknown> | unknown,
	annotations: AgentToolAnnotations = EDIT_ANNOTATIONS,
	hostUndoable: HostUndoCapability = false,
): HostAgentTool {
	const parameters = {
		type: "object",
		properties,
		required,
		additionalProperties: false,
	};
	return {
		name,
		description,
		parameters,
		annotations,
		hostUndoable,
		async execute(args) {
			try {
				validate(parameters, args, "arguments");
				const data = await execute(args);
				return {
					success: true,
					message: `${name} completed.`,
					...(data === undefined
						? {}
						: {
								data:
									data && typeof data === "object" && !Array.isArray(data)
										? (data as Record<string, unknown>)
										: { items: data },
							}),
				};
			} catch (error) {
				return {
					success: false,
					message: error instanceof Error ? error.message : String(error),
				};
			}
		},
	};
}

export function requireElement(ctx: ToolContext, query: unknown) {
	if (typeof query !== "string") throw new Error("elementId is required.");
	const resolved = ctx.resolve.element(query);
	if (!resolved)
		throw new Error("Element is missing or ambiguous; use get_timeline.");
	return resolved;
}
