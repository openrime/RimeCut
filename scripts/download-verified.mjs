import { createHash } from "node:crypto";
import {
	existsSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";

function sha256(path) {
	return createHash("sha256").update(readFileSync(path)).digest("hex");
}

export async function downloadVerified({
	url,
	destination,
	expectedSha256,
	expectedSize,
	attempts = 3,
	timeoutMs = 120_000,
}) {
	let lastError;
	for (let attempt = 1; attempt <= attempts; attempt += 1) {
		rmSync(destination, { force: true });
		try {
			const response = await fetch(url, {
				redirect: "follow",
				signal: AbortSignal.timeout(timeoutMs),
			});
			if (!response.ok)
				throw new Error(`download failed: HTTP ${response.status}`);
			writeFileSync(destination, new Uint8Array(await response.arrayBuffer()));
			const actualSize = statSync(destination).size;
			if (expectedSize !== undefined && actualSize !== expectedSize) {
				throw new Error(
					`size mismatch: expected ${expectedSize} bytes, got ${actualSize}`,
				);
			}
			const actual = sha256(destination);
			if (actual !== expectedSha256) {
				throw new Error(
					`SHA-256 mismatch: expected ${expectedSha256}, got ${actual}`,
				);
			}
			return;
		} catch (error) {
			lastError = error;
			rmSync(destination, { force: true });
			if (attempt < attempts) {
				await new Promise((resolve) => setTimeout(resolve, attempt * 1000));
			}
		}
	}
	if (existsSync(destination)) rmSync(destination, { force: true });
	throw lastError;
}
