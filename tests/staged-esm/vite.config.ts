import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

const fixtureRoot = path.dirname(fileURLToPath(import.meta.url));
const fixturePublicRoot = path.join(fixtureRoot, "public");

function encodedAssetProtocol() {
	return {
		name: "staged-esm-encoded-asset-protocol",
		configureServer(server: {
			middlewares: {
				use: (
					handler: (
						request: { url?: string },
						response: {
							statusCode: number;
							setHeader(name: string, value: string): void;
							end(body?: string | Uint8Array): void;
						},
						next: () => void,
					) => Promise<void>,
				) => void;
			};
		}) {
			server.middlewares.use(async (request, response, next) => {
				let pathname: string;
				try {
					pathname = new URL(request.url ?? "/", "http://localhost").pathname;
				} catch {
					next();
					return;
				}
				let decoded: string;
				try {
					decoded = decodeURIComponent(pathname.slice(1));
				} catch {
					next();
					return;
				}
				if (
					!decoded.startsWith("/fixture/") ||
					decoded.split("/").includes("..")
				) {
					next();
					return;
				}
				try {
					const content = await readFile(
						path.join(fixturePublicRoot, decoded.slice(1)),
					);
					const extension = path.extname(decoded).toLowerCase();
					response.setHeader(
						"content-type",
						extension === ".json"
							? "application/json"
							: extension === ".wasm"
								? "application/wasm"
								: "text/javascript",
					);
					response.end(content);
				} catch {
					response.statusCode = 404;
					response.end("not found");
				}
			});
		},
	};
}

export default defineConfig({
	root: fixtureRoot,
	plugins: [encodedAssetProtocol()],
	server: {
		host: "127.0.0.1",
		port: 0,
		strictPort: false,
	},
	preview: {
		host: "127.0.0.1",
		port: 0,
	},
	build: {
		outDir: path.join(fixtureRoot, "dist"),
		emptyOutDir: true,
		minify: false,
		target: "chrome120",
	},
});
