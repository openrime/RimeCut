import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PUBLIC_LUTS_DIR = path.resolve(__dirname, "../public/effects/luts");
const GENERATED_FILE_PATH = path.resolve(__dirname, "../src/lib/luts/generated-catalog.ts");

function scanLuts() {
	if (!fs.existsSync(PUBLIC_LUTS_DIR)) {
		console.warn(`[generate-luts] LUTs directory not found: ${PUBLIC_LUTS_DIR}`);
		return [];
	}

	const entries = [];
	const categories = fs.readdirSync(PUBLIC_LUTS_DIR, { withFileTypes: true });

	for (const categoryEntry of categories) {
		if (categoryEntry.isDirectory()) {
			const categoryName = categoryEntry.name;
			const categoryPath = path.join(PUBLIC_LUTS_DIR, categoryName);
			
			const files = fs.readdirSync(categoryPath, { withFileTypes: true });
			for (const fileEntry of files) {
				if (fileEntry.isFile() && fileEntry.name.endsWith(".png")) {
					const name = path.basename(fileEntry.name, ".png");
					// The path needs to be absolute from public folder
					const publicPath = `/effects/luts/${categoryName}/${fileEntry.name}`;
					entries.push({
						name,
						path: publicPath,
						category: categoryName.toLowerCase(),
						originalCategoryName: categoryName
					});
				}
			}
		} else if (categoryEntry.isFile() && categoryEntry.name.endsWith(".png")) {
			// Files in root of luts directory
			const name = path.basename(categoryEntry.name, ".png");
			entries.push({
				name,
				path: `/effects/luts/${categoryEntry.name}`,
				category: "uncategorized",
				originalCategoryName: "Uncategorized"
			});
		}
	}

	return entries;
}

function generateCatalogFile() {
	const entries = scanLuts();
	
	const categories = [...new Set(entries.map(e => e.category))];
	// Ensure "apple" is first if it exists, otherwise keep order
	const orderedCategories = categories.sort((a, b) => {
		if (a === "apple") return -1;
		if (b === "apple") return 1;
		return a.localeCompare(b);
	});

	const categoryLabels = entries.reduce((acc, entry) => {
		if (!acc[entry.category]) {
			acc[entry.category] = entry.originalCategoryName;
		}
		return acc;
	}, {});

	const fileContent = `// THIS FILE IS AUTO-GENERATED. DO NOT EDIT MANUALLY.
// Run \`npm run generate:luts\` to update.

export type GeneratedLutCategory = ${orderedCategories.length > 0 ? orderedCategories.map(c => `"${c}"`).join(" | ") : "string"};

export interface GeneratedLutEntry {
	name: string;
	path: string;
	category: string;
	subcategory?: string;
}

export const GENERATED_LUT_CATEGORY_ORDER: string[] = [
	${orderedCategories.map(c => `"${c}"`).join(",\n\t")}
];

export const GENERATED_LUT_CATEGORY_LABELS: Record<string, string> = {
	${Object.entries(categoryLabels).map(([k, v]) => `"${k}": "${v}"`).join(",\n\t")}
};

export const GENERATED_LUT_CATALOG: GeneratedLutEntry[] = [
	${entries.map(e => `{ name: "${e.name}", path: "${e.path}", category: "${e.category}" }`).join(",\n\t")}
];
`;

	fs.writeFileSync(GENERATED_FILE_PATH, fileContent, "utf8");
	console.log(`[generate-luts] Generated catalog with ${entries.length} LUTs across ${categories.length} categories.`);
}

generateCatalogFile();
