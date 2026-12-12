import {
	GENERATED_LUT_CATALOG,
	GENERATED_LUT_CATEGORY_LABELS,
	GENERATED_LUT_CATEGORY_ORDER,
	type GeneratedLutCategory,
} from "./generated-catalog";

export type LutCategory = GeneratedLutCategory | "custom";

export interface LutEntry {
	name: string;
	path: string;
	category: LutCategory;
	subcategory?: string;
	format?: "png-2d" | "cube-3d";
	projectId?: string;
	id?: string;
}

export const LUT_CATEGORY_ORDER: LutCategory[] = [
	...(GENERATED_LUT_CATEGORY_ORDER as LutCategory[]),
	"custom",
];

export const LUT_CATEGORY_LABELS: Record<LutCategory, string> = {
	apple: "Apple",
	uncategorized: "Uncategorized",
	...GENERATED_LUT_CATEGORY_LABELS,
	custom: "Custom",
};

export const LUT_CATALOG: LutEntry[] = GENERATED_LUT_CATALOG as LutEntry[];
