import { describe, expect, it } from "bun:test";
import { createFormatter, flatten, formatScoped } from "../formatter";

describe("i18n formatter", () => {
	it("flattens nested JSON, ignoring _meta", () => {
		expect(
			flatten({
				_meta: { namespace: "common" },
				actions: { save: "Save", cancel: "Cancel" },
				language: { label: "Language" },
			}),
		).toEqual({
			"actions.save": "Save",
			"actions.cancel": "Cancel",
			"language.label": "Language",
		});
	});

	it("flattens with a namespace prefix so useT lookups match", () => {
		// Real load path: loader.ts calls `flatten(json, namespace)` so the
		// keys become `<namespace>.<...>` — matches what `useT(ns)` prepends.
		expect(
			flatten(
				{ actions: { save: "Save" }, editor_header: { exit_project: "Exit" } },
				"common",
			),
		).toEqual({
			"common.actions.save": "Save",
			"common.editor_header.exit_project": "Exit",
		});
	});

	it("resolves keys in the requested locale", () => {
		const fmt = createFormatter("zh-CN", {
			en: { "actions.save": "Save" },
			"zh-CN": { "actions.save": "保存" },
		});
		expect(fmt.format("actions.save")).toBe("保存");
	});

	it("falls back through the chain when a key is missing", () => {
		// zh-TW → zh-CN → en; here zh-TW has no key, zh-CN does.
		const fmt = createFormatter("zh-TW", {
			en: { greet: "Hello" },
			"zh-CN": { greet: "你好" },
		});
		expect(fmt.format("greet")).toBe("你好");
	});

	it("returns the key itself for a fully missing lookup", () => {
		const fmt = createFormatter("en", { en: {} });
		expect(fmt.format("nope.at.all")).toBe("nope.at.all");
	});

	it("handles ICU plural forms", () => {
		const fmt = createFormatter("en", {
			en: {
				clips: "{count, plural, =0 {No clips} one {# clip} other {# clips}}",
			},
		});
		expect(fmt.format("clips", { count: 0 })).toBe("No clips");
		expect(fmt.format("clips", { count: 1 })).toBe("1 clip");
		expect(fmt.format("clips", { count: 7 })).toBe("7 clips");
	});
});

it("renders provider-owned labels from a scoped plugin surface", () => {
	const formatter = createFormatter("en", {
		en: {
			"provider.example.filter.tilt": "Tilt filter",
			"common.field.amount": "Amount",
			"field.amount": "Other",
		},
	});
	expect(
		formatScoped(formatter, "common", "provider.example.filter.tilt"),
	).toBe("Tilt filter");
	expect(formatScoped(formatter, "common", "field.amount")).toBe("Amount");
});
