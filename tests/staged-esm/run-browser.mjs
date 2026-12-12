import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

const fixtureRoot = path.dirname(fileURLToPath(import.meta.url));
const browser =
	process.env.RIMECUT_BROWSER_BINARY ??
	[
		"C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
		"C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
		"C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
		"C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
		"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
		"/usr/bin/google-chrome",
		"/usr/bin/chromium",
	].find((candidate) => existsSync(candidate));
if (!browser) {
	throw new Error(
		"Set RIMECUT_BROWSER_BINARY to a Chrome/Chromium executable to run the staged ESM fixture",
	);
}

const server = await createServer({
	configFile: path.join(fixtureRoot, "vite.config.ts"),
	server: { host: "127.0.0.1", port: 0, strictPort: false },
});
let output = "";
try {
	await server.listen();
	const url = server.resolvedUrls?.local?.[0];
	if (!url) throw new Error("Vite fixture server did not expose a local URL");
	output = await new Promise((resolve, reject) => {
		const child = spawn(
			browser,
			[
				"--headless",
				"--disable-gpu",
				"--no-sandbox",
				"--virtual-time-budget=10000",
				"--dump-dom",
				url,
			],
			{ stdio: ["ignore", "pipe", "ignore"] },
		);
		let dom = "";
		child.stdout.on("data", (chunk) => {
			dom += chunk;
		});
		child.once("error", reject);
		child.once("close", () => resolve(dom));
	});
} finally {
	await server.close();
}

const status = output.match(
	/<pre id="status" data-status="([^"]+)">([\s\S]*?)<\/pre>/,
);
if (status?.[1] !== "passed") {
	console.error(`Staged ESM browser fixture failed:\n${status?.[2] ?? output}`);
	process.exitCode = 1;
} else {
	console.log(`Staged ESM browser fixture passed:\n${status[2]}`);
}
