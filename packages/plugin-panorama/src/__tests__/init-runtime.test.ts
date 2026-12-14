import { initializePanoramaCameraGeometry } from "@rimecut/provider-panorama-direct";
import { expect, mock, test } from "bun:test";
import type {
	FrameReadback,
	InjectionHandler,
	PluginHostServices,
	PrepareTextureRegistration,
	DecodedFrame,
	ShaderRegistration,
} from "@rimecut/api";
import type {
	PanoramaShaderRegistration,
	PanoramaStitchPrepareContext,
	PanoramaStitchRuntime,
} from "@rimecut/panorama-contract";
import { directPanoramaStitchProvider } from "@rimecut/provider-panorama-direct";
import panoramaFeature from "../index";
import { buildPanoramaElementParams } from "../params";
import { getStitchProviderForMode } from "../stitch-providers";

mock.module("@rimecut/native-host", () => ({
	invokeNativeBinary: async () => new Uint8Array(),
}));

function hostServices(): PluginHostServices {
	return {
		platform: "windows",
		assets: {
			resolve: () => "panorama_audio_bg.wasm",
			read: async () => new ArrayBuffer(0),
		},
		compositor: {} as never,
		capabilities: {
			get: () => directPanoramaStitchProvider,
			getAll: () => [directPanoramaStitchProvider],
		} as never,
		texture: {} as never,
		media: {} as never,
		stabilizer: {} as never,
		editor: {} as never,
		ui: {} as never,
		host: {} as never,
		hasFeature: () => false,
	};
}

function adaptiveProvider(overrides: Record<string, unknown> = {}) {
	return {
		...directPanoramaStitchProvider,
		id: "org.example.adaptive",
		label: "nn-features",
		stitchModes: ["direct", "nn-features"],
		...overrides,
	};
}

function prepareHandler(): InjectionHandler<"render.prepareFrame"> {
	const handler = panoramaFeature
		.getHandlers()
		.find(
			(candidate): candidate is InjectionHandler<"render.prepareFrame"> =>
				candidate.point === "render.prepareFrame",
		);
	if (!handler) throw new Error("Missing render.prepareFrame handler");
	return handler;
}

function surfaceDisposeHandler(): InjectionHandler<"render.surfaceDispose"> {
	const handler = panoramaFeature
		.getHandlers()
		.find(
			(candidate): candidate is InjectionHandler<"render.surfaceDispose"> =>
				candidate.point === "render.surfaceDispose",
		);
	if (!handler) throw new Error("Missing render.surfaceDispose handler");
	return handler;
}

function frameHandler(): InjectionHandler<"render.frame"> {
	const handler = panoramaFeature
		.getHandlers()
		.find(
			(candidate): candidate is InjectionHandler<"render.frame"> =>
				candidate.point === "render.frame",
		);
	if (!handler) throw new Error("Missing render.frame handler");
	return handler;
}

function prepareContext({
	instanceKey = "clip",
	sourceInstanceKey = instanceKey,
	surfaceId,
	mode = "nn-features",
	params = {},
	sourcePtsUs = 1_000_000,
	frameIndex = 3,
	readbacks = [],
}: {
	instanceKey?: string;
	sourceInstanceKey?: string;
	surfaceId?: string;
	mode?: string;
	params?: Record<string, unknown>;
	sourcePtsUs?: number;
	frameIndex?: number;
	readbacks?: readonly FrameReadback[];
} = {}) {
	return {
		instanceKey,
		sourceInstanceKey,
		surfaceId,
		mediaAsset: { id: "asset", panoramic: {} },
		params: { "panorama.stitchMode": mode, ...params },
		localTime: 1,
		elementLocalTime: 2,
		sourcePtsUs,
		sourceTextureId: "video",
		sourceWidth: 1280,
		sourceHeight: 720,
		outputWidth: 1280,
		outputHeight: 720,
		frameIndex,
		readbacks,
	};
}

test("Direct provider initializes without a runtime", async () => {
	await expect(panoramaFeature.init?.(hostServices())).resolves.toBeUndefined();
	expect(prepareHandler()).toBeDefined();
	await panoramaFeature.dispose?.();
});

test("old output-camera providers are rejected before runtime init and Direct remains available", async () => {
	let initialized = false;
	const incompatible = adaptiveProvider({
		outputCameraContract: "stereographic-erp-avm-bowl",
		initRuntime: async () => {
			initialized = true;
			throw new Error("Old runtime must not start");
		},
	});
	const services = hostServices();
	services.capabilities = {
		get: () => directPanoramaStitchProvider,
		getAll: () => [incompatible, directPanoramaStitchProvider],
	} as never;
	try {
		await panoramaFeature.init?.(services);
		expect(initialized).toBe(false);
		expect(getStitchProviderForMode("nn-features")).toBeNull();
		expect(getStitchProviderForMode("direct")).toBe(
			directPanoramaStitchProvider,
		);
	} finally {
		await panoramaFeature.dispose?.();
	}
});

test("compositor provider follows the current host compositor", async () => {
	const first = {} as PluginHostServices["compositor"];
	const second = {} as PluginHostServices["compositor"];
	let current = first;
	const services = {
		...hostServices(),
		get compositor() {
			return current;
		},
	};

	await panoramaFeature.init?.(services);
	current = second;
	const provider = panoramaFeature
		.getProviders?.()
		.find(({ capability }) => capability === "render.frame.compositor/v1");
	expect(provider?.implementation).toBe(second);
	await panoramaFeature.dispose?.();
});

test("runtime init receives the shared readback and resource seams", async () => {
	const readbacks: FrameReadback[] = [
		{ id: "controlpts", bytes: new Uint8Array([1, 2]), frameIndex: 7 },
	];
	const resets: Array<string | undefined> = [];
	let runtimeContext: Record<string, unknown> | undefined;
	class HostCompositor {
		nativeGpu = false;
		async takeFrameReadbacks() {
			return readbacks;
		}
		async resetProgramResources(namespace?: string) {
			resets.push(namespace);
		}
	}
	const provider = adaptiveProvider({
		async initRuntime(context: Record<string, unknown>) {
			runtimeContext = context;
			return null;
		},
	});
	const compositor = new HostCompositor();
	await panoramaFeature.init?.({
		...hostServices(),
		compositor: compositor as never,
		capabilities: { get: () => provider, getAll: () => [provider] } as never,
	});
	try {
		expect(runtimeContext?.nativeCompositor).toBe(false);
		compositor.nativeGpu = true;
		expect(runtimeContext?.nativeCompositor).toBe(true);
		expect(typeof runtimeContext?.invokeNativeBinary).toBe("function");
		expect(
			await (
				runtimeContext?.takeFrameReadbacks as () => Promise<FrameReadback[]>
			)(),
		).toEqual(readbacks);
		await (
			runtimeContext?.resetProgramResources as (
				namespace?: string,
			) => Promise<void>
		)("nn-features");
		expect(resets).toEqual(["nn-features"]);
	} finally {
		await panoramaFeature.dispose?.();
	}
});

test("prepareFrame receives readbacks and exact frame identity", async () => {
	const calls: unknown[] = [];
	const runtime: PanoramaStitchRuntime = {
		stitchModes: ["direct", "nn-features"],
		isAvailable: () => true,
		prepareFrame: (ctx) => {
			calls.push(ctx);
		},
		dispose: () => {},
	};
	const provider = adaptiveProvider({
		async initRuntime() {
			return runtime;
		},
	});
	await panoramaFeature.init?.({
		...hostServices(),
		capabilities: { get: () => provider, getAll: () => [provider] } as never,
	});
	try {
		const readbacks: FrameReadback[] = [
			{
				id: "surf-corners",
				bytes: new Uint8Array([4, 5, 6, 7]),
				frameIndex: 12,
			},
		];
		await prepareHandler().handle(
			prepareContext({ sourcePtsUs: 2_000_000, frameIndex: 13, readbacks }),
		);
		expect(calls).toEqual([
			{
				instanceKey: "clip",
				localTime: 1,
				elementLocalTime: 2,
				sourceTextureId: "video",
				sourcePtsUs: 2_000_000,
				sourceWidth: 1280,
				sourceHeight: 720,
				requestedStitchMode: "nn-features",
				frameIndex: 13,
				readbacks,
			},
		]);
	} finally {
		await panoramaFeature.dispose?.();
	}
});

test("prepare frame carries the host output size and this frame's rear sample", async () => {
	const calls: PanoramaStitchPrepareContext[] = [];
	const registrations: PrepareTextureRegistration[] = [];
	const runtime: PanoramaStitchRuntime = {
		stitchModes: ["direct", "nn-features"],
		isAvailable: () => true,
		prepareFrame: (ctx) => {
			calls.push(ctx);
		},
		dispose: () => {},
	};
	const rear = {
		kind: "external" as const,
		source: {} as CanvasImageSource,
		width: 2880,
		height: 2880,
		timestamp: 1,
	};
	const rearRequests: Array<{
		mediaId: string;
		timeSeconds: number;
		instanceKey?: string;
	}> = [];
	await panoramaFeature.init?.({
		...hostServices(),
		capabilities: {
			get: () =>
				adaptiveProvider({
					async initRuntime() {
						return runtime;
					},
				}),
			getAll: () => [
				adaptiveProvider({
					async initRuntime() {
						return runtime;
					},
				}),
			],
		} as never,
		texture: {
			getDualTrackFrame: (
				mediaId: string,
				timeSeconds: number,
				instanceKey?: string,
			) => {
				rearRequests.push({ mediaId, timeSeconds, instanceKey });
				return { rear };
			},
		} as never,
	});
	try {
		await prepareHandler().handle({
			...prepareContext({
				mode: "nn-features",
				instanceKey: "main/clip",
				sourceInstanceKey: "__scene:4:|main/clip",
			}),
			mediaAsset: {
				id: "pano-asset",
				panoramic: { projection: "fisheye", needsStitching: true },
			},
			outputWidth: 1920,
			outputHeight: 1080,
			sourceFrame: {
				kind: "native-texture",
				textureId: "front-A",
				width: 1280,
				height: 720,
				timestamp: 1,
				pairedRear: rear,
			},
			resolveParam: (_key, _time, fallback) => fallback,
			resolveDiscreteParam: (_key, _time, fallback) => fallback,
			registerPrepareTexture: (texture) => registrations.push(texture),
			submitPreparePasses: async () => [],
		});
		expect(calls).toHaveLength(1);
		// The prepare frame is the same shape buildRenderFrame receives, so the
		// provider can size capture work from the output before render runs.
		expect(calls[0]?.frame).toMatchObject({
			sourceWidth: 1280,
			sourceHeight: 720,
			outputWidth: 1920,
			outputHeight: 1080,
			auxTextureId: "pano-rear:video",
			auxTextureWidth: 2880,
			auxTextureHeight: 2880,
		});
		expect(registrations).toHaveLength(1);
		expect(registrations[0]).toMatchObject({ id: "pano-rear:video" });
		expect(registrations[0]?.frame).toBe(rear);
		expect(rearRequests).toEqual([]);
	} finally {
		await panoramaFeature.dispose?.();
	}
});

test("prepare and projection consume stereo snapshot A after the current cache advances to B", async () => {
	await initializePanoramaCameraGeometry();
	const rearA: DecodedFrame = {
		kind: "native-texture",
		textureId: "rear-A",
		width: 1280,
		height: 720,
		timestamp: 1,
		sampleIndex: 30,
	};
	const sampleA: DecodedFrame = {
		kind: "native-texture",
		textureId: "front-A",
		width: 1280,
		height: 720,
		timestamp: 1,
		sampleIndex: 30,
		pairedRear: rearA,
	};
	let cacheReads = 0;
	const frames: PanoramaStitchPrepareContext["frame"][] = [];
	const registrations: PrepareTextureRegistration[] = [];
	const provider = adaptiveProvider({
		initRuntime: async () => ({
			stitchModes: ["nn-features"],
			isAvailable: () => true,
			prepareFrame: (ctx: PanoramaStitchPrepareContext) => {
				frames.push(ctx.frame);
			},
			dispose: () => {},
		}),
		buildRenderFrame: (ctx: PanoramaStitchPrepareContext["frame"]) => {
			frames.push(ctx);
			return directPanoramaStitchProvider.buildRenderFrame(ctx);
		},
	});
	const services = hostServices();
	services.capabilities = {
		get: () => provider,
		getAll: () => [provider],
	} as never;
	services.texture = {
		getDualTrackFrame: () => {
			cacheReads++;
			return { rear: { ...rearA, textureId: "rear-B", timestamp: 1.04 } };
		},
	} as never;
	await panoramaFeature.init?.(services);
	try {
		const context = {
			...prepareContext(),
			sourceFrame: sampleA,
			mediaAsset: {
				id: "pano-asset",
				panoramic: { projection: "fisheye", needsStitching: true },
			},
			params: { "panorama.mode": "erp", "panorama.stitchMode": "nn-features" },
			resolveParam: (_key: string, _time: number, fallback: number) => fallback,
			resolveDiscreteParam: (
				_key: string,
				_time: number,
				fallback: string | boolean | number,
			) => fallback,
			registerPrepareTexture: (value: PrepareTextureRegistration) =>
				registrations.push(value),
		};
		await prepareHandler().handle(context);
		const contribution = frameHandler().handle(context) as {
			preTransformPassResolver: (input: object) => unknown[];
		};
		const passes = contribution.preTransformPassResolver(context);
		expect(passes.length).toBeGreaterThan(0);
		expect(frames).toHaveLength(2);
		expect(
			frames.every(
				(frame) => frame.auxTextureId === "rear-A" && frame.hasSecondaryFrame,
			),
		).toBe(true);
		expect(registrations[0]?.frame).toBe(rearA);
		expect(cacheReads).toBe(0);
		await expect(
			prepareHandler().handle({
				...context,
				sourceFrame: { ...sampleA, pairedRear: null },
			}),
		).rejects.toThrow("stereo sample unavailable");
		expect(() =>
			contribution.preTransformPassResolver({
				...context,
				sourceFrame: { ...sampleA, pairedRear: null },
			}),
		).toThrow("stereo sample unavailable");
	} finally {
		await panoramaFeature.dispose?.();
	}
});

test("seek and mode switch reset provider state before preparing", async () => {
	const events: string[] = [];
	const runtime: PanoramaStitchRuntime = {
		stitchModes: ["nn-features"],
		isAvailable: () => true,
		prepareFrame: (ctx) => {
			events.push(`prepare:${ctx.requestedStitchMode}:${ctx.sourcePtsUs}`);
		},
		reset: () => {
			events.push("reset");
		},
		resetInstance: (instanceKey) => {
			events.push(`reset:${instanceKey}`);
		},
		dispose: () => {},
	};
	const provider = adaptiveProvider({
		stitchModes: ["nn-features"],
		async initRuntime() {
			return runtime;
		},
	});
	await panoramaFeature.init?.({
		...hostServices(),
		capabilities: {
			get: () => provider,
			getAll: () => [provider, directPanoramaStitchProvider],
		} as never,
	});
	try {
		const handler = prepareHandler();
		await handler.handle(prepareContext({ sourcePtsUs: 5_000_000 }));
		// Contiguous frame: no reset.
		await handler.handle(prepareContext({ sourcePtsUs: 5_040_000 }));
		// Backward seek.
		await handler.handle(prepareContext({ sourcePtsUs: 1_000_000 }));
		// Mode switch.
		await handler.handle(
			prepareContext({ mode: "direct", sourcePtsUs: 1_040_000 }),
		);
		expect(events).toEqual([
			"prepare:nn-features:5000000",
			"prepare:nn-features:5040000",
			"reset:clip",
			"prepare:nn-features:1000000",
			"reset:clip",
		]);
	} finally {
		await panoramaFeature.dispose?.();
	}
});

test("a capture surface preparing the same occurrence never clears the preview state", async () => {
	const events: string[] = [];
	const runtime: PanoramaStitchRuntime = {
		stitchModes: ["nn-features"],
		isAvailable: () => true,
		prepareFrame: (ctx) => {
			events.push(`prepare:${ctx.surfaceId ?? ""}:${ctx.sourcePtsUs}`);
		},
		reset: () => {
			events.push("reset-all");
		},
		resetInstance: (instanceKey, surfaceId) => {
			events.push(`reset:${instanceKey}:${surfaceId ?? ""}`);
		},
		dispose: () => {},
	};
	const provider = adaptiveProvider({
		stitchModes: ["nn-features"],
		async initRuntime() {
			return runtime;
		},
	});
	await panoramaFeature.init?.({
		...hostServices(),
		capabilities: {
			get: () => provider,
			getAll: () => [provider, directPanoramaStitchProvider],
		} as never,
	});
	try {
		const handler = prepareHandler();
		await handler.handle(
			prepareContext({ surfaceId: "preview", sourcePtsUs: 5_000_000 }),
		);
		await handler.handle(
			prepareContext({ surfaceId: "preview", sourcePtsUs: 5_040_000 }),
		);
		// Cover captures the same occurrence at a different PTS. Continuity is
		// per surface, so this must not look like a preview seek.
		await handler.handle(
			prepareContext({ surfaceId: "cover", sourcePtsUs: 1_000_000 }),
		);
		await handler.handle(
			prepareContext({ surfaceId: "preview", sourcePtsUs: 5_080_000 }),
		);
		// Only the cover's own mode switch resets, and only its surface.
		await handler.handle(
			prepareContext({
				surfaceId: "cover",
				mode: "direct",
				sourcePtsUs: 1_040_000,
			}),
		);
		expect(events).toEqual([
			"prepare:preview:5000000",
			"prepare:preview:5040000",
			"prepare:cover:1000000",
			"prepare:preview:5080000",
			"reset:clip:cover",
		]);
	} finally {
		await panoramaFeature.dispose?.();
	}
});

test("instance continuity reset leaves sibling instances prepared", async () => {
	const events: string[] = [];
	const runtime: PanoramaStitchRuntime = {
		stitchModes: ["direct", "nn-features"],
		isAvailable: () => true,
		prepareFrame: (ctx) => {
			events.push(`prepare:${ctx.instanceKey}:${ctx.sourcePtsUs}`);
		},
		reset: () => {
			events.push("reset-all");
		},
		resetInstance: (instanceKey) => {
			events.push(`reset:${instanceKey}`);
		},
		dispose: () => {},
	};
	const provider = adaptiveProvider({
		async initRuntime() {
			return runtime;
		},
	});
	await panoramaFeature.init?.({
		...hostServices(),
		capabilities: { get: () => provider, getAll: () => [provider] } as never,
	});
	try {
		const handler = prepareHandler();
		await handler.handle(
			prepareContext({ instanceKey: "a", sourcePtsUs: 5_000_000 }),
		);
		await handler.handle(
			prepareContext({ instanceKey: "b", sourcePtsUs: 7_000_000 }),
		);
		// B seeks: only B's state is dropped, A's prepared frame survives.
		await handler.handle(
			prepareContext({ instanceKey: "b", sourcePtsUs: 1_000_000 }),
		);
		await handler.handle(
			prepareContext({ instanceKey: "a", sourcePtsUs: 5_040_000 }),
		);
		expect(events).toEqual([
			"prepare:a:5000000",
			"prepare:b:7000000",
			"reset:b",
			"prepare:b:1000000",
			"prepare:a:5040000",
		]);
	} finally {
		await panoramaFeature.dispose?.();
	}
});

test("prepare skips preparation when the runtime does not serve the mode", async () => {
	let prepared = 0;
	const runtime: PanoramaStitchRuntime = {
		stitchModes: ["nn-features"],
		isAvailable: () => true,
		prepareFrame: () => {
			prepared += 1;
		},
		dispose: () => {},
	};
	await panoramaFeature.init?.({
		...hostServices(),
		capabilities: {
			get: () =>
				adaptiveProvider({
					async initRuntime() {
						return runtime;
					},
				}),
			getAll: () => [
				adaptiveProvider({
					async initRuntime() {
						return runtime;
					},
				}),
			],
		} as never,
	});
	try {
		for (const mode of [
			"direct",
			"intelligent",
			"adaptive",
			"surf-features",
			"unknown",
		]) {
			await prepareHandler().handle(prepareContext({ mode }));
		}
		expect(prepared).toBe(0);
		await prepareHandler().handle(prepareContext({ mode: "nn-features" }));
		expect(prepared).toBe(1);
	} finally {
		await panoramaFeature.dispose?.();
	}
});

test("shader registration forwards stage, entry point, bindings and legacy flags", async () => {
	const registration: PanoramaShaderRegistration = {
		id: "surf",
		wgslSource: "@compute @workgroup_size(8) fn main() {}",
		stage: "compute",
		entryPoint: "main",
		bindings: [
			{ group: 0, binding: 0, kind: "uniform" },
			{ group: 0, binding: 1, kind: "storage", readOnly: false, minSize: 64 },
		],
		requiresStorage: false,
	};
	await panoramaFeature.init?.({
		...hostServices(),
		capabilities: {
			get: () =>
				adaptiveProvider({
					registerShaders: () => [registration],
				}),
			getAll: () => [
				adaptiveProvider({
					registerShaders: () => [registration],
				}),
			],
		} as never,
	});
	try {
		const handler = panoramaFeature
			.getHandlers()
			.find(
				(candidate): candidate is InjectionHandler<"render.shaderRegister"> =>
					candidate.point === "render.shaderRegister",
			);
		const result = handler?.handle(undefined) as ShaderRegistration[];
		expect(result).toEqual([
			{
				id: "surf",
				wgslSource: registration.wgslSource,
				stage: "compute",
				entryPoint: "main",
				bindings: registration.bindings,
				requiresStorage: false,
			},
		]);
	} finally {
		await panoramaFeature.dispose?.();
	}
});

test("Direct registration keeps the legacy aux and calibration layout", () => {
	return panoramaFeature.init?.(hostServices()).then(() => {
		const handler = panoramaFeature
			.getHandlers()
			.find(
				(candidate): candidate is InjectionHandler<"render.shaderRegister"> =>
					candidate.point === "render.shaderRegister",
			);
		const result = handler?.handle(undefined) as ShaderRegistration[];
		expect(result).toHaveLength(1);
		expect(result[0]).toMatchObject({
			withAux: true,
			requiresStorage: true,
		});
		return panoramaFeature.dispose?.();
	});
});

test("preserves every stitch mode advertised by the active provider", async () => {
	const premiumProvider = adaptiveProvider({
		stitchModes: ["direct", "nn-features", "opflow"],
	});
	await panoramaFeature.init?.({
		...hostServices(),
		capabilities: {
			get: () => premiumProvider,
			getAll: () => [premiumProvider],
		} as never,
	});
	const { getAvailableStitchModes } = await import(
		"../stitch-mode-availability"
	);
	expect(getAvailableStitchModes()).toEqual([
		"direct",
		"nn-features",
		"opflow",
	]);
	const { resolveSelectableStitchMode } = await import(
		"../stitch-mode-availability"
	);
	expect(resolveSelectableStitchMode("nn-features")).toBe("nn-features");
	expect(resolveSelectableStitchMode("adaptive")).toBe(
		resolveSelectableStitchMode("unknown"),
	);
	expect(getStitchProviderForMode("surf-features")).toBeNull();
	await panoramaFeature.dispose?.();
});

test("a runtime-dependent provider without a runtime advertises no modes of its own", async () => {
	const premiumProvider = adaptiveProvider({
		stitchModes: ["nn-features", "opflow"],
		async initRuntime() {
			return null;
		},
	});
	await panoramaFeature.init?.({
		...hostServices(),
		capabilities: {
			get: () => premiumProvider,
			getAll: () => [premiumProvider],
		} as never,
	});
	const { getAvailableStitchModes } = await import(
		"../stitch-mode-availability"
	);
	expect(getAvailableStitchModes()).toEqual([]);
	await panoramaFeature.dispose?.();

	// Direct is its own provider: its modes appear even while the Premium
	// runtime is unavailable.
	await panoramaFeature.init?.({
		...hostServices(),
		capabilities: {
			get: () => directPanoramaStitchProvider,
			getAll: () => [premiumProvider, directPanoramaStitchProvider],
		} as never,
	});
	expect(getAvailableStitchModes()).toEqual(["direct"]);
	await panoramaFeature.dispose?.();
});

test("provider-owned settings disappear when the provider is disposed", async () => {
	const key = "example.panorama.compensation";
	await panoramaFeature.init?.({
		...hostServices(),
		capabilities: {
			get: () => ({
				...directPanoramaStitchProvider,
				settings: [
					{
						key,
						label: "example.compensation",
						type: "boolean",
						default: false,
					},
				],
			}),
			getAll: () => [
				{
					...directPanoramaStitchProvider,
					settings: [
						{
							key,
							label: "example.compensation",
							type: "boolean",
							default: false,
						},
					],
				},
			],
		} as never,
	});
	try {
		expect(
			buildPanoramaElementParams().some((param) => param.key === key),
		).toBe(true);
	} finally {
		await panoramaFeature.dispose?.();
	}
	expect(buildPanoramaElementParams().some((param) => param.key === key)).toBe(
		false,
	);
});

test("saved unsupported modes fall back to Direct without a matching runtime", async () => {
	await panoramaFeature.init?.(hostServices());
	try {
		const handler = frameHandler();
		const params = {
			"panorama.mode": "erp",
			"panorama.stitchMode": "nn-features",
		};
		const context = {
			params,
			mediaAsset: {
				panoramic: { projection: "fisheye", needsStitching: true },
			},
			outputWidth: 1280,
			outputHeight: 720,
			resolveParam: (_key: string, _time: number, fallback: number) => fallback,
			resolveDiscreteParam: (
				_key: string,
				_time: number,
				fallback: string | number | boolean,
			) => fallback,
		};
		const result = handler.handle(context) as {
			preTransformPassResolver: (context: object) => unknown;
		};
		const frameContext = {
			localTime: 0,
			elementLocalTime: 0,
			instanceKey: "clip",
			sourceTextureId: "video",
			sourceFrame: {
				kind: "native-texture",
				textureId: "front",
				width: 1280,
				height: 720,
				timestamp: 0,
				pairedRear: {
					kind: "native-texture",
					textureId: "rear",
					width: 1280,
					height: 720,
					timestamp: 0,
				},
			} satisfies DecodedFrame,
			sourcePtsUs: 0,
			sourceWidth: 1280,
			sourceHeight: 720,
			exact: false,
		};
		for (const mode of [
			"direct",
			"nn-features",
			"opflow",
			"adaptive",
			"unknown",
		]) {
			const savedParams = { ...params, "panorama.stitchMode": mode };
			const saved = handler.handle({
				...context,
				params: savedParams,
			}) as typeof result;
			expect(saved.preTransformPassResolver(frameContext)).toEqual(
				result.preTransformPassResolver(frameContext),
			);
			expect(savedParams["panorama.stitchMode"]).toBe(mode);
		}
	} finally {
		await panoramaFeature.dispose?.();
	}
});

test("surface teardown clears continuity and releases provider sessions", async () => {
	const events: string[] = [];
	const runtime: PanoramaStitchRuntime = {
		stitchModes: ["direct", "nn-features"],
		isAvailable: () => true,
		prepareFrame: (ctx) => {
			events.push(`prepare:${ctx.surfaceId ?? ""}:${ctx.sourcePtsUs}`);
		},
		releaseSurface: (surfaceId) => {
			events.push(`release:${surfaceId}`);
		},
		reset: () => {
			events.push("reset-all");
		},
		dispose: () => {},
	};
	const provider = adaptiveProvider({
		async initRuntime() {
			return runtime;
		},
	});
	await panoramaFeature.init?.({
		...hostServices(),
		capabilities: { get: () => provider, getAll: () => [provider] } as never,
	});
	try {
		const prepare = prepareHandler();
		await prepare.handle(
			prepareContext({ surfaceId: "cover", sourcePtsUs: 5_000_000 }),
		);
		await prepare.handle(
			prepareContext({ surfaceId: "preview", sourcePtsUs: 7_000_000 }),
		);
		await surfaceDisposeHandler().handle({ surfaceId: "cover" });
		expect(events).toEqual([
			"prepare:cover:5000000",
			"prepare:preview:7000000",
			"release:cover",
		]);
		// The cover's continuity entry is gone, so a later frame at an older
		// PTS starts a fresh one-shot surface instead of looking like a seek.
		await prepare.handle(
			prepareContext({ surfaceId: "cover", sourcePtsUs: 1_000_000 }),
		);
		// The live preview's continuity entry survived.
		await prepare.handle(
			prepareContext({ surfaceId: "preview", sourcePtsUs: 7_040_000 }),
		);
		// A leaked cover prepare-state would have treated the older PTS as a
		// seek and reset the runtime.
		expect(events).toEqual([
			"prepare:cover:5000000",
			"prepare:preview:7000000",
			"release:cover",
			"prepare:cover:1000000",
			"prepare:preview:7040000",
		]);
	} finally {
		await panoramaFeature.dispose?.();
	}
});

await initializePanoramaCameraGeometry();
