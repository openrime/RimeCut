import { create } from "zustand";
import {
	persist,
	createJSONStorage,
	type StateStorage,
} from "zustand/middleware";
import {
	DEFAULT_LOCALE_PREFERENCE,
	LOCALE_STORAGE_KEY,
	PREFERENCES_STORAGE_KEY,
	isSupportedLocalePreference,
	type LocalePreference,
} from "@/lib/i18n";
import type { CodecBackendPreference } from "@rimecut/api/plugin";
import {
	DEFAULT_PUBLIC_PROVIDER_SELECTIONS,
	normalizeProviderId,
	parseCapabilityId,
} from "@rimecut/api/shared";
import {
	getInitialCodecPreference,
	isCodecBackendPreference,
} from "@/lib/codecs/preferences";
import { getCurrentPlatform } from "@/lib/plugins/platform";

/**
 * User preferences persisted across sessions under `PREFERENCES_STORAGE_KEY`
 * (`rimecut-preferences`). `locale` stores a `LocalePreference` (`"system"`
 * to follow the host/browser language, or an explicit concrete `Locale`),
 * mirroring the raw value written to `LOCALE_STORAGE_KEY` (`rimecut-locale`)
 * in localStorage and cookies.
 */
const DEFAULT_CODEC_PREFERENCE = getInitialCodecPreference(
	getCurrentPlatform(),
);

/**
 * Migrate legacy split `{ decode, encode }` codec preferences (v0/v1) onto the
 * unified v2 `CodecBackendPreference` string. `decode` was the authoritative
 * session/GPU lock identity, so it wins when split; valid v2 strings pass
 * through unchanged.
 */
export function migratePersistedCodecPreference(
	value: unknown,
	fallback: CodecBackendPreference = DEFAULT_CODEC_PREFERENCE,
): CodecBackendPreference {
	if (isCodecBackendPreference(value)) return value;
	if (value !== null && typeof value === "object" && !Array.isArray(value)) {
		const record = value as { decode?: unknown; encode?: unknown };
		if (isCodecBackendPreference(record.decode)) return record.decode;
		if (isCodecBackendPreference(record.encode)) return record.encode;
	}
	return fallback;
}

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
	locale: LocalePreference;
	setLocale: (next: LocalePreference) => void;
	mediaInspectorTab: string;
	setMediaInspectorTab: (id: string) => void;
	codec: CodecBackendPreference;
	setCodecBackend: (preference: CodecBackendPreference) => void;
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
			locale: DEFAULT_LOCALE_PREFERENCE,
			setLocale: (next) => set({ locale: next }),
			mediaInspectorTab: "map",
			setMediaInspectorTab: (id) => set({ mediaInspectorTab: id }),
			codec: DEFAULT_CODEC_PREFERENCE,
			setCodecBackend: (preference) => set({ codec: preference }),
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
			version: 2,
			storage: createJSONStorage(getPreferencesStateStorage),
			// v0 wrote provider ids verbatim; v0/v1 persisted split
			// `{ decode, encode }` codec preferences. Normalize provider pins
			// and collapse split codec preferences onto one unified backend.
			migrate: (persisted) => {
				const stored = persisted as
					| (Partial<Omit<PreferencesState, "codec">> & { codec?: unknown })
					| undefined;
				if (!stored) return persisted as PreferencesState;
				return {
					...stored,
					codec: migratePersistedCodecPreference(
						stored.codec,
						DEFAULT_CODEC_PREFERENCE,
					),
					providerSelections: migratePersistedProviderSelections(stored),
				} as PreferencesState;
			},
			// Migrate: an older `persist` snapshot might have shipped an
			// unsupported locale (e.g. from a future or removed language) or
			// legacy split codec preferences.
			merge: (persisted, current) => {
				const stored = persisted as
					| (Partial<Omit<PreferencesState, "codec">> & { codec?: unknown })
					| undefined;
				const candidate = stored?.locale;
				return {
					...current,
					locale: isSupportedLocalePreference(candidate)
						? candidate
						: current.locale,
					mediaInspectorTab:
						typeof stored?.mediaInspectorTab === "string"
							? stored.mediaInspectorTab
							: current.mediaInspectorTab,
					codec: migratePersistedCodecPreference(stored?.codec, current.codec),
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
