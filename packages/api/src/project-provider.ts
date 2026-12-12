import { parseCapabilityId } from "./capability";
import { normalizeProviderId } from "./provider-identity";

export interface ProviderLock {
	readonly providerId: string;
	readonly capabilityVersion: `v${number}`;
}

export interface ProviderConfig {
	readonly schemaVersion: number;
	readonly data: Readonly<Record<string, JsonValue>>;
}

export type JsonValue =
	| null
	| boolean
	| number
	| string
	| readonly JsonValue[]
	| { readonly [key: string]: JsonValue };

export interface ProjectProviderState {
	readonly projectSchemaVersion: 2;
	readonly providers: Readonly<Record<string, ProviderLock>>;
	readonly providerConfig: Readonly<Record<string, ProviderConfig>>;
}

export const EMPTY_PROJECT_PROVIDER_STATE: ProjectProviderState = {
	projectSchemaVersion: 2,
	providers: {},
	providerConfig: {},
};

export function parseProjectProviderState(
	value: unknown,
): ProjectProviderState | null {
	if (!isRecord(value) || value.projectSchemaVersion !== 2) return null;
	if (!isRecord(value.providers) || !isRecord(value.providerConfig))
		return null;

	const providers: Record<string, ProviderLock> = {};
	for (const [capability, lock] of Object.entries(value.providers)) {
		if (!parseCapabilityId(capability) || !isRecord(lock)) return null;
		if (
			typeof lock.providerId !== "string" ||
			lock.providerId.length === 0 ||
			typeof lock.capabilityVersion !== "string" ||
			!/^v[1-9][0-9]*$/.test(lock.capabilityVersion)
		)
			return null;
		providers[capability] = {
			providerId: lock.providerId,
			capabilityVersion: lock.capabilityVersion as `v${number}`,
		};
	}

	const providerConfig: Record<string, ProviderConfig> = {};
	for (const [providerId, config] of Object.entries(value.providerConfig)) {
		if (providerId.length === 0 || !isRecord(config)) return null;
		if (
			!Number.isSafeInteger(config.schemaVersion) ||
			(config.schemaVersion as number) < 1 ||
			!isRecord(config.data) ||
			!isJsonValue(config.data)
		)
			return null;
		providerConfig[providerId] = {
			schemaVersion: config.schemaVersion as number,
			data: config.data as Readonly<Record<string, JsonValue>>,
		};
	}

	return { projectSchemaVersion: 2, providers, providerConfig };
}

export function updateProviderLock(
	state: ProjectProviderState,
	capability: string,
	lock: ProviderLock | null,
): ProjectProviderState {
	if (!parseCapabilityId(capability)) {
		throw new TypeError(`Invalid capability id: ${capability}`);
	}
	const providers = { ...state.providers };
	if (lock === null) delete providers[capability];
	else {
		const providerId = normalizeProviderId(lock.providerId);
		providers[capability] =
			providerId === lock.providerId ? lock : { ...lock, providerId };
	}
	return { ...state, providers };
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isJsonValue(value: unknown): value is JsonValue {
	if (value === null || typeof value === "boolean" || typeof value === "string")
		return true;
	if (typeof value === "number") return Number.isFinite(value);
	if (Array.isArray(value)) return value.every(isJsonValue);
	return isRecord(value) && Object.values(value).every(isJsonValue);
}
