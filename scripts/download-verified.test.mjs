import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { downloadVerified } from "./download-verified.mjs";

const bytes = Buffer.from("verified download fixture");
const digest = createHash("sha256").update(bytes).digest("hex");
const url = `data:application/octet-stream;base64,${bytes.toString("base64")}`;

test("writes content only after SHA-256 verification", async () => {
	const root = mkdtempSync(join(tmpdir(), "rimecut-download-"));
	const destination = join(root, "download.bin");
	try {
		await downloadVerified({ url, destination, expectedSha256: digest });
		assert.deepEqual(readFileSync(destination), bytes);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("removes a download with the wrong digest", async () => {
	const root = mkdtempSync(join(tmpdir(), "rimecut-download-"));
	const destination = join(root, "download.bin");
	try {
		await assert.rejects(
			downloadVerified({
				url,
				destination,
				expectedSha256: "0".repeat(64),
				attempts: 2,
			}),
			/SHA-256 mismatch/,
		);
		assert.equal(existsSync(destination), false);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("removes a download with the wrong size", async () => {
	const root = mkdtempSync(join(tmpdir(), "rimecut-download-"));
	const destination = join(root, "download.bin");
	try {
		await assert.rejects(
			downloadVerified({
				url,
				destination,
				expectedSha256: digest,
				expectedSize: bytes.length + 1,
				attempts: 1,
			}),
			/size mismatch/,
		);
		assert.equal(existsSync(destination), false);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
