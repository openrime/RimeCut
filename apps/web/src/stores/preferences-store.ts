import { create } from "zustand";
import {
	persist,
	createJSONStorage,
	type StateStorage,
} from "zustand/middleware";
import {
	DEFAULT_LOCALE,
	LOCALE_STORAGE_KEY,
	PREFERENCES_STORAGE_KEY,
	isSupportedLocale,
	type Locale,
} from "@/lib/i18n";
import type {
	CodecBackendOperation,
	CodecBackendPreference,
} from "@rimecut/api/plugin";
import {
	DEFAULT_PUBLIC_PROVIDER_SELECTIONS,
	normalizeProviderId,
	parseCapabilityId,
} from "@rimecut/api/shared";
import {
	getInitialCodecPreferences,
	isCodecBackendPreference,
	type CodecPreferences,
} from "@/lib/codecs/preferences";
import { getCurrentPlatform } from "@/lib/plugins/platform";

/**
 * User preferences persisted across sessions.
 *
 * Currently just `locale`. When the doc's "theme override" or other
 * user-level toggles land, add fields here rather than proliferating stores.
 * Persistence uses the same key (`rimecut-locale`) as the cookie stamped by
 * `<I18nProvider>` on locale change — a browser reload after the first
 * switch reads its locale from either the cookie (Next SSR) or this store
 * (Tauri, and post-hydration on web).
 */
const DEFAULT_CODEC_PREFERENCES = getInitialCodecPreferences(
	getCurrentPlatform(),
);

export type ProviderSelections = Readonly<Record<string, string>>;

export function sanitizeProviderSelections(value: unknown): ProviderSelections {
	if (!value || typeof value !== "object" || Array.isArray(value)) return {};
	const selections: Record<string, string> = {};
	for (const [capability, providerId] of Object.entries(
		value as Record<string, unknown>,
	)) {
		if (!parseCapabilityId(capability)) continue;
		if (typeof providerId !== "string" || providerId.length === 0) continue;
		selections[capability] = normalizeProviderId(providerId);
	}
	return selections;
}

// Legacy default pins that used to seed `providerSelections`. Once we removed
// the seed (default-provider-set.ts) the stored pin still lingers in every
// user's localStorage — and because `preferences.providerSelections` is the
// authoritative resolver hint (capability-lookup.ts), a stale pin keeps a
// higher-priority premium provider from ever winning. Drop entries whose
// value exactly matches the old public seed so the migration is idempotent
// and never mangles an intentional user or project pin.
const STALE_PUBLIC_DEFAULT_PINS: Readonly<Record<string, string>> = {
	"compute.gyro.fusion/v1": "org.rimecut.gyro",
	"compute.gyro.filter/v1": "org.rimecut.gyro",
	"compute.tracking.track/v1": "org.rimecut.tracking",
};

export function stripStalePublicDefaultPins(
	selections: ProviderSelections,
): ProviderSelections {
	const next: Record<string, string> = { ...selections };
	for (const [capability, stalePublicId] of Object.entries(
		STALE_PUBLIC_DEFAULT_PINS,
	)) {
		if (next[capability] === stalePublicId) delete next[capability];
	}
	return next;
}

/**
 * Persisted v0 snapshots wrote provider ids verbatim. Normalize first so a
 * historic pin maps onto the canonical identity, then drop the retired
 * public seed pins; unknown and third-party ids stay untouched.
 */
function migratePersistedProviderSelections(
	value: unknown,
): ProviderSelections {
	const stored =
		value !== null && typeof value === "object"
			? (value as { providerSelections?: unknown })
			: undefined;
	return stripStalePublicDefaultPins(
		sanitizeProviderSelections(stored?.providerSelections),
	);
}

/**
 * Seed `providerSelections` with the public default ProviderSet
 * (docs/rimecut-refactor.md §14.2.6). Persisted user overrides take
 * precedence — the default only fills capabilities the user has not
 * pinned yet. The result is safe to feed directly into the store.
 */
export function withDefaultProviderSelections(
	overrides: ProviderSelections,
): ProviderSelections {
	return { ...DEFAULT_PUBLIC_PROVIDER_SELECTIONS, ...overrides };
}

interface PreferencesState {
	locale: Locale;
	setLocale: (next: Locale) => void;
	mediaInspectorTab: string;
	setMediaInspectorTab: (id: string) => void;
	codec: CodecPreferences;
	setCodecBackend: (
		operation: CodecBackendOperation,
		preference: CodecBackendPreference,
	) => void;
	providerSelections: ProviderSelections;
	setProviderSelection: (capability: string, providerId: string | null) => void;
	clearProviderSelections: () => void;
}

function getPreferencesStateStorage(): StateStorage {
	if (typeof localStorage === "undefined") {
		throw new ReferenceError("localStorage is not defined");
	}
	return {
		getItem: (name) => {
			const direct = localStorage.getItem(name);
			if (direct !== null) return direct;
			const legacy = localStorage.getItem(LOCALE_STORAGE_KEY);
			if (legacy?.startsWith("{")) return legacy;
			return null;
		},
		setItem: (name, value) => {
			localStorage.setItem(name, value);
		},
		removeItem: (name) => {
			localStorage.removeItem(name);
		},
	};
}

export const usePreferencesStore = create<PreferencesState>()(
	persist(
		(set) => ({
			locale: DEFAULT_LOCALE,
			setLocale: (next) => set({ locale: next }),
			mediaInspectorTab: "map",
			setMediaInspectorTab: (id) => set({ mediaInspectorTab: id }),
			codec: DEFAULT_CODEC_PREFERENCES,
			setCodecBackend: (operation, preference) =>
				set((state) => ({
					codec: { ...state.codec, [operation]: preference },
				})),
			providerSelections: withDefaultProviderSelections({}),
			setProviderSelection: (capability, providerId) =>
				set((state) => {
					const selections = { ...state.providerSelections };
					if (providerId === null) delete selections[capability];
					else selections[capability] = normalizeProviderId(providerId);
					return { providerSelections: selections };
				}),
			clearProviderSelections: () =>
				set({ providerSelections: withDefaultProviderSelections({}) }),
		}),
		{
			name: PREFERENCES_STORAGE_KEY,
			version: 1,
			storage: createJSONStorage(getPreferencesStateStorage),
			// v0 wrote provider ids verbatim. Normalize on upgrade so a
			// persisted historic pin cannot shadow the canonical identity
			// after rehydrate; unknown and third-party ids stay untouched.
			migrate: (persisted) => {
				const stored = persisted as Partial<PreferencesState> | undefined;
				if (!stored) return persisted as PreferencesState;
				return {
					...stored,
					providerSelections: migratePersistedProviderSelections(stored),
				} as PreferencesState;
			},
			// Migrate: an older `persist` snapshot might have shipped an
			// unsupported locale (e.g. from a future or removed language).
			// Falling back to en is safer than a crash on rehydrate.
			merge: (persisted, current) => {
				const stored = persisted as Partial<PreferencesState> | undefined;
				const candidate = stored?.locale;
				const storedCodec = stored?.codec;
				return {
					...current,
					locale: isSupportedLocale(candidate) ? candidate : current.locale,
					mediaInspectorTab:
						typeof stored?.mediaInspectorTab === "string"
							? stored.mediaInspectorTab
							: current.mediaInspectorTab,
					codec: {
						decode: isCodecBackendPreference(storedCodec?.decode)
							? storedCodec.decode
							: current.codec.decode,
						encode: isCodecBackendPreference(storedCodec?.encode)
							? storedCodec.encode
							: current.codec.encode,
					},
					providerSelections: withDefaultProviderSelections(
						stripStalePublicDefaultPins(
							sanitizeProviderSelections(stored?.providerSelections),
						),
					),
				};
			},
			// Only serialize the locale slice; setters are functions and would
			// break JSON.stringify anyway, but be explicit.
			partialize: (state) => ({
				locale: state.locale,
				mediaInspectorTab: state.mediaInspectorTab,
				codec: state.codec,
				providerSelections: state.providerSelections,
			}),
		},
	),
);
