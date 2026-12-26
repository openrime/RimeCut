import { describe, expect, it } from "bun:test";
import IntlMessageFormat from "intl-messageformat";
import gyroStabilizerFeature from "@rimecut/plugin-gyro-stabilizer";
import mapViewFeature from "@rimecut/plugin-map-view";
import panoramaFeature from "@rimecut/plugin-panorama";
import trackingFeature from "@rimecut/plugin-tracking";
import { panoramaDirectProviderModule } from "@rimecut/provider-panorama-direct";
import { trackingProviderModule } from "@rimecut/provider-tracking";
import { trackingYolov8nProviderModule } from "@rimecut/provider-tracking-yolov8n";
import { CRITICAL_NAMESPACES, LOCALES } from "../config";
import { loadBundle } from "../loader";

describe("i18n 9-locale parity and ICU validity", () => {
	for (const namespace of CRITICAL_NAMESPACES) {
		it(`maintains exact 9-locale key parity and valid ICU templates for ${namespace}`, async () => {
			const enBag = await loadBundle("en", namespace);
			const enKeys = Object.keys(enBag).sort();
			expect(enKeys.length).toBeGreaterThan(0);

			for (const locale of LOCALES) {
				const bag = await loadBundle(locale, namespace);
				const keys = Object.keys(bag).sort();
				expect(keys, `key mismatch in ${locale}/${namespace}`).toEqual(enKeys);
				for (const key of enKeys) {
					const value = bag[key];
					expect(
						value.trim().length,
						`empty translation at ${locale}:${key}`,
					).toBeGreaterThan(0);
					expect(
						() => new IntlMessageFormat(value, locale),
						`invalid ICU syntax at ${locale}:${key}`,
					).not.toThrow();
				}
			}
		});
	}

	const PUBLIC_I18N_MODULES = [
		gyroStabilizerFeature,
		mapViewFeature,
		panoramaFeature,
		trackingFeature,
		panoramaDirectProviderModule,
		trackingProviderModule,
		trackingYolov8nProviderModule,
	] as const;

	for (const mod of PUBLIC_I18N_MODULES) {
		it(`maintains exact 9-locale parity for module ${mod.id}`, () => {
			expect(mod.i18n).toBeDefined();
			const messages = mod.i18n?.messages ?? {};
			const enBag = messages.en as Record<string, string> | undefined;
			expect(enBag).toBeDefined();
			const enKeys = Object.keys(enBag ?? {}).sort();
			expect(enKeys.length).toBeGreaterThan(0);

			for (const locale of LOCALES) {
				const bag = messages[locale] as Record<string, string> | undefined;
				expect(bag, `${mod.id} missing locale ${locale}`).toBeDefined();
				expect(
					Object.keys(bag ?? {}).sort(),
					`${mod.id} key mismatch in ${locale}`,
				).toEqual(enKeys);
				for (const key of enKeys) {
					const value = bag?.[key] ?? "";
					expect(
						value.trim().length,
						`${mod.id} empty translation at ${locale}:${key}`,
					).toBeGreaterThan(0);
					expect(
						() => new IntlMessageFormat(value, locale),
						`${mod.id} invalid ICU syntax at ${locale}:${key}`,
					).not.toThrow();
				}
			}
		});
	}
});
