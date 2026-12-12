import { describe, expect, test } from "bun:test";
import type { TScene } from "@/lib/timeline/types";
import type { TemplateDefinition } from "@/lib/templates/types";
import { TemplateManager } from "@/core/managers/template-manager";

function userTemplate(id: string): TemplateDefinition {
	return {
		id,
		version: 1,
		name: `Template ${id}`,
		description: "",
		thumbnail: "",
		tags: [],
		category: "intro",
		level: "template",
		duration: 120_000,
		aspectRatio: "16:9",
		params: [],
		scene: {
			id: "s",
			name: "S",
			tracks: { main: [], overlay: [], audio: [] },
		} as unknown as TScene,
		assets: [],
		source: "community",
		createdAt: new Date().toISOString(),
	};
}

function managerWithTemplates(...templates: TemplateDefinition[]) {
	// IDB persistence is unavailable in unit tests; the manager treats a
	// failure as a silent no-op, so only the in-memory store matters here.
	const manager = new TemplateManager({
		project: { getActive: () => null },
		templates: { getTemplate: () => null },
	} as never);
	for (const template of templates) {
		manager.store.register(template);
	}
	return manager;
}

describe("TemplateManager.deleteUserTemplate", () => {
	test("drops the template from the listing immediately", async () => {
		const manager = managerWithTemplates(userTemplate("tpl-1"));
		expect(manager.listTemplates().some((t) => t.id === "tpl-1")).toBeTrue();

		await manager.deleteUserTemplate("tpl-1");

		// The panel lists from the store; the deleted row must be gone
		// without a page reload (previously only IndexedDB was cleared).
		expect(manager.listTemplates().some((t) => t.id === "tpl-1")).toBeFalse();
		expect(manager.getTemplate("tpl-1")).toBeNull();
	});

	test("keeps other templates intact", async () => {
		const manager = managerWithTemplates(
			userTemplate("tpl-1"),
			userTemplate("tpl-2"),
		);
		await manager.deleteUserTemplate("tpl-1");
		const remaining = manager.listTemplates().map((t) => t.id);
		expect(remaining).toContain("tpl-2");
		expect(remaining).not.toContain("tpl-1");
	});
});
