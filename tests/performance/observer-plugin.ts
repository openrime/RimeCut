import path from "node:path";
import type { Plugin } from "vite";

type TickTarget = {
	file: string;
	sampler: string;
	metric: "raf" | "preview" | "decoder" | "compositor";
};

const virtualObserverId = "virtual:rimecut-performance-observer";
const resolvedVirtualObserverId = `\0${virtualObserverId}`;

function normalizedPath(value: string): string {
	return value.replace(/\\/g, "/");
}

function tickTargetFor(id: string): TickTarget | undefined {
	const normalizedId = normalizedPath(id.split("?")[0]);
	const targets: TickTarget[] = [
		{
			file: "/apps/web/src/lib/status-bar/raf-sampler.ts",
			sampler: "rafSampler",
			metric: "raf",
		},
		{
			file: "/apps/web/src/components/editor/panels/preview/index.tsx",
			sampler: "previewSampler",
			metric: "preview",
		},
		{
			file: "/apps/web/src/services/video-cache/paired-producer.ts",
			sampler: "decodingSampler",
			metric: "decoder",
		},
		{
			file: "/apps/web/src/services/renderer/compositor/wasm-compositor.ts",
			sampler: "compositionSampler",
			metric: "compositor",
		},
	];
	return targets.find((target) => normalizedId.endsWith(target.file));
}

export function createPerformanceObserverPlugin(
	observerRuntimePath: string,
): Plugin {
	return {
		name: "rimecut-performance-observer",
		enforce: "pre",
		resolveId(id) {
			if (id === virtualObserverId) return resolvedVirtualObserverId;
			return null;
		},
		load(id) {
			if (id !== resolvedVirtualObserverId) return null;
			return `export { recordPerformanceTick, registerPerformanceMetric } from ${JSON.stringify(normalizedPath(path.resolve(observerRuntimePath)))};`;
		},
		transform(code, id) {
			const target = tickTargetFor(id);
			const isWorkerEntrypoint = normalizedPath(id.split("?")[0]).endsWith(
				".worker.ts",
			);
			if (!target && !isWorkerEntrypoint) return null;
			if (!target) {
				return {
					code: `import "${virtualObserverId}";\n${code}`,
					map: null,
				};
			}
			const expression = `${target.sampler}.tick()`;
			if (!code.includes(expression))
				throw new Error(
					`performance sampler tick is missing: ${target.metric} in ${id}`,
				);
			const record = `recordPerformanceTick("${target.metric}"); ${expression}`;
			return {
				code: `import { recordPerformanceTick, registerPerformanceMetric } from "${virtualObserverId}";\nregisterPerformanceMetric("${target.metric}");\n${code.replaceAll(expression, record)}`,
				map: null,
			};
		},
	};
}
