import { defineConfig, searchForWorkspaceRoot } from "vite";
import react from "@vitejs/plugin-react-swc";
import wasm from "vite-plugin-wasm";
import path from "node:path";
import { aiProxyPlugin } from "./src/plugins/vite-plugin-ai-proxy";
import { ortWasmPlugin } from "./src/plugins/vite-plugin-ort-wasm";
import { externalPluginAssetsPlugin } from "./src/plugins/vite-plugin-external-plugin-assets";
import { generateRotatedSeam } from "../../scripts/generate-rotated-seam.mjs";
import { resolveTauriBuildPlatform } from "./build-platform";
generateRotatedSeam();

const host = process.env.TAURI_DEV_HOST;

// TAURI_ENV_PLATFORM: "darwin" (macOS), "ios", "windows", "linux", "android"
const platform = resolveTauriBuildPlatform(process.env, process.platform);
const pluginCandidatesModule =
	process.env.RIMECUT_PLUGIN_CANDIDATES ??
	path.resolve(__dirname, "../web/src/lib/plugins/plugin-candidates.ts");
const pluginCandidatesPath = path.isAbsolute(pluginCandidatesModule)
	? pluginCandidatesModule
	: path.resolve(__dirname, pluginCandidatesModule);

export default defineConfig({
	plugins: [
		react(),
		wasm(),
		aiProxyPlugin(),
		ortWasmPlugin(),
		externalPluginAssetsPlugin(),
	],

	worker: {
		format: "es",
		plugins: () => [wasm()],
	},

	publicDir: path.resolve(__dirname, "../web/public"),

	clearScreen: false,

	envPrefix: ["VITE_", "TAURI_ENV_*"],

	define: {
		// JavaScript plugins are discovered from resource_dir/plugins. The core
		// Tauri adapters remain stable while codec backends switch at runtime.
		// NEXT_PUBLIC_DISABLE_PLUGINS forces all optional plugins off.
		"process.env.NEXT_PUBLIC_DISABLE_PLUGINS": JSON.stringify(
			process.env.NEXT_PUBLIC_DISABLE_PLUGINS === "1" ? "1" : "",
		),
		"process.env.NEXT_PUBLIC_RIMECUT_CODEC": JSON.stringify(
			process.env.RIMECUT_CODEC ?? "",
		),
		"process.env.NEXT_PUBLIC_ONLINE_CALIBRATION_DEBUG": JSON.stringify(
			process.env.NEXT_PUBLIC_ONLINE_CALIBRATION_DEBUG === "1" ? "1" : "",
		),
		__TAURI_PLATFORM__: JSON.stringify(platform),
	},

	resolve: {
		// External plugin workspaces supplied via RIMECUT_PLUGIN_CANDIDATES can
		// carry their own node_modules copies of React for standalone builds and
		// tests. Always resolve react / react-dom (including jsx-runtime, client,
		// and server subpaths) from the Tauri host root so production Rollup chunks
		// never embed a second React dispatcher.
		dedupe: ["react", "react-dom"],
		alias: [
			// Bundle canonical workspace API entrypoints from source. Package exports
			// target publish-time dist files, which do not exist in a clean checkout.
			// Keep subpaths ahead of the exact root alias so Vite never rewrites
			// `@rimecut/api/headless` as `src/index.ts/headless`.
			{
				find: "@rimecut/api/plugin",
				replacement: path.resolve(
					__dirname,
					"../../packages/api/src/plugin.ts",
				),
			},
			{
				find: "@rimecut/api/shared",
				replacement: path.resolve(
					__dirname,
					"../../packages/api/src/shared.ts",
				),
			},
			{
				find: "@rimecut/api/headless/host",
				replacement: path.resolve(
					__dirname,
					"../../packages/api/src/headless/host/index.ts",
				),
			},
			{
				find: "@rimecut/api/headless",
				replacement: path.resolve(
					__dirname,
					"../../packages/api/src/headless/index.ts",
				),
			},
			{
				find: "@rimecut/api/react",
				replacement: path.resolve(__dirname, "../../packages/api/src/react.ts"),
			},
			{
				find: "@rimecut/native-host",
				replacement: path.resolve(
					__dirname,
					"src/plugins/native-host-runtime.ts",
				),
			},
			{
				find: /^@rimecut\/api$/,
				replacement: path.resolve(__dirname, "../../packages/api/src/index.ts"),
			},
			{
				find: "@rimecut/media-telemetry",
				replacement: path.resolve(
					__dirname,
					"../../packages/media-telemetry/src/index.ts",
				),
			},
			{
				find: "@rimecut/gyro-contract",
				replacement: path.resolve(
					__dirname,
					"../../packages/gyro-contract/src/index.ts",
				),
			},
			{
				find: "@rimecut/inference-contract",
				replacement: path.resolve(
					__dirname,
					"../../packages/inference-contract/src/index.ts",
				),
			},
			{
				find: "rimecut-plugin-candidates",
				replacement: pluginCandidatesPath,
			},
			// Next.js module shims (must be before the general @/ alias)
			{
				find: "next/image",
				replacement: path.resolve(__dirname, "src/shims/next-image.tsx"),
			},
			{
				find: "next/link",
				replacement: path.resolve(__dirname, "src/shims/next-link.tsx"),
			},
			{
				find: "next/navigation",
				replacement: path.resolve(__dirname, "src/shims/next-navigation.ts"),
			},
			{
				find: "next/font/google",
				replacement: path.resolve(__dirname, "src/shims/next-font.ts"),
			},
			{
				find: "next/script",
				replacement: path.resolve(__dirname, "src/shims/next-script.tsx"),
			},

			// Server dependency shims
			{
				find: "@/lib/ai/llm-host",
				replacement: path.resolve(__dirname, "src/shims/llm-host.ts"),
			},
			{
				find: "@/lib/ai/web-search-host",
				replacement: path.resolve(__dirname, "src/shims/web-search-host.ts"),
			},
			{
				find: "@/lib/env/web",
				replacement: path.resolve(__dirname, "src/shims/env-web.ts"),
			},
			{
				find: "@/lib/feedback/components/feedback-popover",
				replacement: path.resolve(__dirname, "src/shims/feedback-popover.tsx"),
			},
			{
				find: /^@\/lib\/feedback\/types$/,
				replacement: path.resolve(__dirname, "src/shims/feedback-types.ts"),
			},
			{
				find: /^@\/lib\/feedback\/queries$/,
				replacement: path.resolve(__dirname, "src/shims/feedback.ts"),
			},
			{
				find: /^@\/lib\/feedback$/,
				replacement: path.resolve(__dirname, "src/shims/feedback.ts"),
			},
			{
				find: "@/lib/changelog/components/changelog-notification",
				replacement: path.resolve(
					__dirname,
					"src/shims/changelog-notification.tsx",
				),
			},
			{
				find: /^@\/lib\/db$/,
				replacement: path.resolve(__dirname, "src/shims/db.ts"),
			},
			{
				find: /^@\/lib\/rate-limit$/,
				replacement: path.resolve(__dirname, "src/shims/rate-limit.ts"),
			},
			{
				find: "botid/client",
				replacement: path.resolve(__dirname, "src/shims/botid-client.tsx"),
			},
			{
				find: "@/components/editor/mobile-gate",
				replacement: path.resolve(__dirname, "src/shims/mobile-gate.tsx"),
			},

			{
				find: "@/lib/codecs/diagnostics",
				replacement: path.resolve(__dirname, "src/shims/codec-diagnostics.ts"),
			},
			// Platform source transport; keep shared upload interaction code unchanged.
			{
				find: "@/lib/media/file-upload-source",
				replacement: path.resolve(__dirname, "src/shims/native-file-upload.ts"),
			},
			{
				find: "@/lib/media/network-source",
				replacement: path.resolve(
					__dirname,
					"src/shims/native-network-source.ts",
				),
			},
			// Path-backed media always needs the Tauri Mediabunny source adapter,
			// independently of whether frame decoding is native or WebCodecs-based.
			{
				find: "@/lib/media/input-source",
				replacement: path.resolve(
					__dirname,
					"src/shims/native-media-input-source.ts",
				),
			},
			// Tauri platform adapters are stable. Codec sessions route through the
			// explicit runtime backend selection rather than build-time aliases.
			{
				find: "@/services/video-cache/service",
				replacement: path.resolve(
					__dirname,
					"src/shims/runtime-video-cache.ts",
				),
			},
			{
				find: "@/lib/media/processing",
				replacement: path.resolve(
					__dirname,
					"src/shims/native-media-processing.ts",
				),
			},

			{
				find: "@/services/template/template-file-saver",
				replacement: path.resolve(
					__dirname,
					"src/shims/template-file-saver.ts",
				),
			},
			{
				find: "@/services/storage/project-file-io",
				replacement: path.resolve(__dirname, "src/shims/project-file-io.ts"),
			},
			{
				find: "@/lib/export/save-target",
				replacement: path.resolve(__dirname, "src/shims/native-save-target.ts"),
			},
			{
				find: "@/lib/export/streaming-output",
				replacement: path.resolve(
					__dirname,
					"src/shims/native-streaming-output.ts",
				),
			},
			// Native YOLO tracking remains independent of codec selection. It probes
			// its own dynamically discovered plugin and otherwise uses the WASM path.
			{
				find: "@/lib/tracking/native-yolo-tracking-method",
				replacement: path.resolve(
					__dirname,
					"src/shims/native-yolo-tracking-method.ts",
				),
			},

			{
				find: "@/lib/headless/runtime-engine",
				replacement: path.resolve(__dirname, "src/headless/runtime-engine.ts"),
			},
			{
				find: "rimecut-wasm",
				replacement: path.resolve(__dirname, "../../rust/wasm/pkg"),
			},

			// General alias: @/ -> web source
			{ find: "@", replacement: path.resolve(__dirname, "../web/src") },
		],
	},

	optimizeDeps: {
		// The editor's lazy ONNX import must not trigger a reload on first open.
		include: ["onnxruntime-web", "onnxruntime-web/webgpu", "mediabunny"],
		// Lockfile changes don't always invalidate Vite's dependency cache when
		// multiple Bun workspaces share a package store.
		force: true,
	},

	server: {
		port: 5173,
		strictPort: true,
		host: host || "127.0.0.1",
		// React SWC Fast Refresh injects `$RefreshSig$` wrappers into shared
		// TSX modules. Tauri's headless Worker runs those modules in a separate
		// realm without the HTML refresh preamble, so HMR turns Worker bootstrap
		// failures into `host-init-failed: $RefreshSig$ is not defined`.
		hmr: false,
		fs: {
			allow: [
				searchForWorkspaceRoot(__dirname),
				...(process.env.RIMECUT_PLUGIN_ASSET_DIRS?.split(path.delimiter) ?? []),
				...(process.env.RIMECUT_PLUGIN_ASSET_DIR
					? [path.resolve(process.env.RIMECUT_PLUGIN_ASSET_DIR)]
					: []),
			],
		},
		watch: {
			ignored: ["**/src-tauri/**"],
		},
	},

	build: {
		target: ["windows", "android"].includes(platform)
			? "chrome130"
			: "safari15",
		minify: !process.env.TAURI_ENV_DEBUG ? "esbuild" : false,
		sourcemap: !!process.env.TAURI_ENV_DEBUG,
	},
});
