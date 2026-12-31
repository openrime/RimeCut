import { describe, expect, test } from "bun:test";
import type { ProgramPassSubmission, ShaderRegistration } from "@rimecut/api";
import {
	collectProgramPassShaderIds,
	isDeferredPluginShader,
	PluginShaderRegistry,
	toShaderRegistrationPayload,
} from "../plugin-shader-registry";

const EAGER_SHADER: ShaderRegistration = {
	id: "plugin:frag",
	wgslSource:
		"@fragment fn fs_main() -> @location(0) vec4<f32> { return vec4<f32>(1.0); }",
};

const STORAGE_EAGER_SHADER: ShaderRegistration = {
	id: "plugin:gyro",
	wgslSource:
		"@fragment fn fs_gyro() -> @location(0) vec4<f32> { return vec4<f32>(1.0); }",
	requiresStorage: true,
};

const DEFERRED_COMPUTE_SHADER: ShaderRegistration = {
	id: "plugin:compute",
	wgslSource: "@compute @workgroup_size(1) fn main() {}",
	stage: "compute",
	onProgramPass: true,
};

describe("plugin-shader-registry", () => {
	test("partitions eager and deferred shaders, skips unsupported storage shaders, and resets cleanly", () => {
		const registry = new PluginShaderRegistry();
		const skipped: string[] = [];

		expect(isDeferredPluginShader(EAGER_SHADER)).toBe(false);
		expect(isDeferredPluginShader(DEFERRED_COMPUTE_SHADER)).toBe(true);

		const eager = registry.collectPendingEagerShaders(
			[[EAGER_SHADER, STORAGE_EAGER_SHADER, DEFERRED_COMPUTE_SHADER]],
			{
				supportsStorageBuffers: false,
				onSkipStorage: (shader) => skipped.push(shader.id),
			},
		);
		expect(eager.map((shader) => shader.id)).toEqual(["plugin:frag"]);
		expect(skipped).toEqual(["plugin:gyro"]);
		expect(registry.hasDeferredShaders()).toBe(true);
		expect(registry.hasSkippedStorage("plugin:gyro")).toBe(true);

		registry.markRegistered("plugin:frag");
		expect(
			registry.collectPendingEagerShaders(
				[[EAGER_SHADER, STORAGE_EAGER_SHADER, DEFERRED_COMPUTE_SHADER]],
				{ supportsStorageBuffers: false },
			),
		).toEqual([]);

		// Deferred shader resolves only when referenced, and skips once registered.
		const deferred = registry.collectPendingDeferredShaders([
			"plugin:compute",
			"plugin:compute",
			"unknown",
		]);
		expect(deferred.map((shader) => shader.id)).toEqual(["plugin:compute"]);
		registry.markRegistered("plugin:compute");
		expect(registry.collectPendingDeferredShaders(["plugin:compute"])).toEqual(
			[],
		);

		// Reset clears registered, skipped, and deferred tracking.
		registry.reset();
		expect(registry.hasRegistered("plugin:frag")).toBe(false);
		expect(registry.hasSkippedStorage("plugin:gyro")).toBe(false);
		expect(registry.hasDeferredShaders()).toBe(false);
	});

	test("filters pending shaders asynchronously once storage support is resolved and strips host-only hints", () => {
		const registry = new PluginShaderRegistry();
		const pending = registry.collectPendingEagerShaders([
			[EAGER_SHADER, STORAGE_EAGER_SHADER],
		]);
		expect(pending.map((shader) => shader.id)).toEqual([
			"plugin:frag",
			"plugin:gyro",
		]);

		const admissible = registry.filterForStorageSupport(pending, false);
		expect(admissible.map((shader) => shader.id)).toEqual(["plugin:frag"]);
		expect(registry.hasSkippedStorage("plugin:gyro")).toBe(true);

		const payload = toShaderRegistrationPayload(DEFERRED_COMPUTE_SHADER);
		expect(payload).toEqual({
			id: "plugin:compute",
			wgslSource: DEFERRED_COMPUTE_SHADER.wgslSource,
			stage: "compute",
		});
		expect("onProgramPass" in payload).toBe(false);
	});

	test("extracts referenced pass shader IDs from program pass submissions", () => {
		const submission: ProgramPassSubmission = {
			instanceKey: "scene/clip",
			frameIndex: 1,
			sourceTextureId: "front",
			sourceWidth: 16,
			sourceHeight: 16,
			passes: [
				{ shader: "plugin:compute" },
				{ shader: "" },
				{ shader: "plugin:compute" },
			],
		};
		expect([...collectProgramPassShaderIds(submission)]).toEqual([
			"plugin:compute",
		]);
	});
});
