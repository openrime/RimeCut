import { afterEach, expect, test } from "bun:test";
import type {
	GyroFilterProvider,
	GyroFusionProvider,
	GyroMethodCatalog,
} from "@rimecut/gyro-contract";
import {
	getGyroSyncProvider,
	setGyroFeatureServices,
} from "../runtime-services";
import {
	releaseAllGyroSessions,
	setGyroSessionProviders,
	getGyroPoseSession,
	releaseGyroSession,
} from "../pose-sessions";
import { getActiveGyroMethodCatalog } from "../method-catalog";
import { prepareBasicStabilization } from "../runtime";
import { stabilizerService } from "../stabilizer-service";

const premiumCatalog: GyroMethodCatalog = {
	modes: ["offline"],
	fusion: [
		{
			id: "vqf",
			label: "premium.fusion.vqf",
			wasmMethod: 2,
			modes: ["offline"],
			gravityAssist: true,
		},
	],
	smoothing: [
		{
			id: "plain",
			label: "test.smoothing.plain",
			wasmMethod: 0,
			modes: ["offline"],
			scope: "all",
		},
	],
	defaults: {
		mode: "offline",
		fusion: "vqf",
		smoothing: "plain",
		panoramaSmoothing: "plain",
	},
};
const publicCatalog: GyroMethodCatalog = {
	...premiumCatalog,
	fusion: [
		{
			id: "gyro",
			label: "public.fusion.gyro",
			wasmMethod: 1,
			modes: ["offline"],
			gravityAssist: false,
		},
	],
	defaults: { ...premiumCatalog.defaults, fusion: "gyro" },
};

function pair(
	id: string,
	catalog: GyroMethodCatalog,
	integrateCalls: string[],
): { fusion: GyroFusionProvider; filter: GyroFilterProvider } {
	const methods = catalog.fusion.map((method) => method.wasmMethod);
	const fusion: GyroFusionProvider = {
		methodCatalog: catalog,
		supportedMethods: methods,
		supportsWorkerPreview: () => true,
		async integrate(_input, options) {
			if (!methods.includes(options.method)) {
				throw new Error(`[${id}] unsupported fusion method ${options.method}`);
			}
			integrateCalls.push(`${id}:${options.method}`);
			return { id: `${id}:s`, assetId: "asset", payload: {} };
		},
		reintegrate() {},
		getCorrection() {
			return undefined;
		},
		getRollingShutterCorrections() {
			return undefined;
		},
		getFrameTransform() {
			return undefined;
		},
		updateParams() {},
		release() {},
	};
	const filter: GyroFilterProvider = {
		methodCatalog: catalog,
		supportedMethods: [],
		async smooth() {},
	};
	return { fusion, filter };
}

function servicesWith(providers: Record<string, unknown>) {
	return {
		assets: {
			resolve: (relativePath: string) => relativePath,
			read: async () => new ArrayBuffer(0),
		},
		capabilities: { get: (capability: string) => providers[capability] },
	} as Parameters<typeof setGyroFeatureServices>[0];
}

const mediaAsset = {
	id: "asset",
	width: 2880,
	height: 2880,
	fps: 30,
	duration: 10,
	gyro: { hasImu: true, hasQuaternions: false },
};

afterEach(() => {
	releaseAllGyroSessions();
	setGyroSessionProviders(null);
});

test("provider resolution swaps the active catalog atomically with the pair", () => {
	const premium = pair("org.rimecut.rimeflow-gyro", premiumCatalog, []);
	const resolve: Record<string, unknown> = {
		"compute.gyro.fusion/v1": premium.fusion,
		"compute.gyro.filter/v1": premium.filter,
	};
	setGyroFeatureServices(servicesWith(resolve));
	expect(getActiveGyroMethodCatalog()).toBe(premiumCatalog);

	// A later project lock flips the resolver to the public pair without a
	// new feature init; the active catalog must follow the resolved pair.
	const fallback = pair("org.rimecut.gyro", publicCatalog, []);
	resolve["compute.gyro.fusion/v1"] = fallback.fusion;
	resolve["compute.gyro.filter/v1"] = fallback.filter;
	const integrateCalls: string[] = [];
	const runnable = pair("org.rimecut.gyro", publicCatalog, integrateCalls);
	resolve["compute.gyro.fusion/v1"] = runnable.fusion;
	resolve["compute.gyro.filter/v1"] = runnable.filter;

	prepareBasicStabilization("asset", mediaAsset, { "gyro.enabled": true });
});

test("stabilization prepares through the resolved pair with its own catalog", async () => {
	const integrateCalls: string[] = [];
	const premium = pair("org.rimecut.rimeflow-gyro", premiumCatalog, []);
	const resolve: Record<string, unknown> = {
		"compute.gyro.fusion/v1": premium.fusion,
		"compute.gyro.filter/v1": premium.filter,
	};
	setGyroFeatureServices(servicesWith(resolve));

	// Project lock arrives after init: resolver now yields the public pair
	// whose only fusion method is 1, while the still-active catalog defaults
	// to the premium method 2. Params must be built from the resolved pair.
	const runnable = pair("org.rimecut.gyro", publicCatalog, integrateCalls);
	resolve["compute.gyro.fusion/v1"] = runnable.fusion;
	resolve["compute.gyro.filter/v1"] = runnable.filter;

	await prepareBasicStabilization("asset", mediaAsset, {
		"gyro.enabled": true,
	});
	expect(integrateCalls).toEqual(["org.rimecut.gyro:1"]);
});

test("thumbnail preparation applies provider params once without a second filter pass", async () => {
	const events: string[] = [];
	const selected = pair("org.example.gyro", publicCatalog, events);
	selected.fusion.updateParams = (_session, _params, panoramic) => {
		events.push(panoramic ? "prepare:panoramic" : "prepare:flat");
	};
	selected.filter.smooth = async () => {
		events.push("filter:smooth");
	};
	setGyroSessionProviders(selected);
	const asset = {
		...mediaAsset,
		panoramic: { projection: "fisheye", needsStitching: true },
	};
	await stabilizerService.prepare("asset", asset);
	await stabilizerService.prepare("asset", asset);
	expect(events).toEqual(["org.example.gyro:1", "prepare:panoramic"]);
});

test("independent thumbnail preparation reads real telemetry identity without changing preview params", async () => {
	const selected = pair("org.example.gyro", publicCatalog, []);
	const sources: string[] = [];
	const updates: Array<{ id: string; smoothness: number }> = [];
	const released: string[] = [];
	selected.fusion.integrate = async (input) => {
		sources.push(input.assetId);
		return {
			id: `owned:${sources.length}`,
			assetId: input.assetId,
			payload: {},
		};
	};
	selected.fusion.updateParams = (session, params) => {
		updates.push({ id: session.id, smoothness: params.smoothness });
	};
	selected.fusion.release = (session) => {
		released.push(session.id);
	};
	setGyroSessionProviders(selected);
	await prepareBasicStabilization("asset", mediaAsset, {
		"gyro.enabled": true,
		"gyro.smoothness": 0.25,
	});
	const preview = getGyroPoseSession("asset");
	await prepareBasicStabilization(
		"__thumbnail:gyro",
		mediaAsset,
		{ "gyro.enabled": true },
		{ sourceAssetId: "asset" },
	);
	expect(sources).toEqual(["asset", "asset"]);
	expect(updates).toEqual([
		{ id: "owned:1", smoothness: 0.25 },
		{ id: "owned:2", smoothness: 1 },
	]);
	expect(getGyroPoseSession("asset")).toBe(preview);
	releaseGyroSession("__thumbnail:gyro");
	expect(released).toEqual(["owned:2"]);
	expect(getGyroPoseSession("asset")).toBe(preview);
});

test("releases the previous provider session when the resolved pair changes", async () => {
	const calls: string[] = [];
	const first = pair("first", premiumCatalog, calls);
	const second = pair("second", publicCatalog, calls);
	let releases = 0;
	first.fusion.release = () => {
		releases++;
	};
	setGyroSessionProviders(first);
	try {
		await prepareBasicStabilization("switch", mediaAsset, {
			"gyro.enabled": true,
		});
		setGyroSessionProviders(second);
		await prepareBasicStabilization("switch", mediaAsset, {
			"gyro.enabled": true,
		});
		expect(calls).toEqual(["first:2", "second:1"]);
		expect(releases).toBe(1);
	} finally {
		releaseGyroSession("switch");
		setGyroSessionProviders(null);
	}
});

test("auto sync is optional and follows the installed capability", () => {
	const baseline = pair("baseline", publicCatalog, []);
	const capabilities: Record<string, unknown> = {
		"compute.gyro.fusion/v1": baseline.fusion,
		"compute.gyro.filter/v1": baseline.filter,
	};
	setGyroFeatureServices(servicesWith(capabilities));
	expect(getGyroSyncProvider()).toBeUndefined();
	const estimator = { estimate: () => Promise.reject(new Error("probe")) };
	capabilities["compute.gyro.sync/v1"] = estimator;
	expect(getGyroSyncProvider()).toBe(estimator);
	delete capabilities["compute.gyro.sync/v1"];
	expect(getGyroSyncProvider()).toBeUndefined();
});
