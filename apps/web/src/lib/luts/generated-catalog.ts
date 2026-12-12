// THIS FILE IS AUTO-GENERATED. DO NOT EDIT MANUALLY.
// Run `npm run generate:luts` to update.

export type GeneratedLutCategory = "apple" | "uncategorized";

export interface GeneratedLutEntry {
	name: string;
	path: string;
	category: string;
	subcategory?: string;
}

export const GENERATED_LUT_CATEGORY_ORDER: string[] = [
	"apple",
	"uncategorized"
];

export const GENERATED_LUT_CATEGORY_LABELS: Record<string, string> = {
	"apple": "Apple",
	"uncategorized": "Uncategorized"
};

export const GENERATED_LUT_CATALOG: GeneratedLutEntry[] = [
	{ name: "Apple Black", path: "/effects/luts/Apple/Apple Black.png", category: "apple" },
	{ name: "Apple Intense Cold", path: "/effects/luts/Apple/Apple Intense Cold.png", category: "apple" },
	{ name: "Apple Intense Warm", path: "/effects/luts/Apple/Apple Intense Warm.png", category: "apple" },
	{ name: "Apple Intense", path: "/effects/luts/Apple/Apple Intense.png", category: "apple" },
	{ name: "Apple Mono", path: "/effects/luts/Apple/Apple Mono.png", category: "apple" },
	{ name: "Apple Silver", path: "/effects/luts/Apple/Apple Silver.png", category: "apple" },
	{ name: "Apple Spectacular Cold", path: "/effects/luts/Apple/Apple Spectacular Cold.png", category: "apple" },
	{ name: "Apple Spectacular Warm", path: "/effects/luts/Apple/Apple Spectacular Warm.png", category: "apple" },
	{ name: "Apple Spectacular", path: "/effects/luts/Apple/Apple Spectacular.png", category: "apple" },
	{ name: "square_01", path: "/effects/luts/square_01.png", category: "uncategorized" }
];
