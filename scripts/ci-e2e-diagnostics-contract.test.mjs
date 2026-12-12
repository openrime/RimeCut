import { readFileSync } from "node:fs";
import { test } from "node:test";
import assert from "node:assert/strict";

const config = readFileSync("tests/ui_automation/wdio.conf.ts", "utf8");

test("failed tests and hooks share the page-state diagnostics", () => {
	assert.match(config, /async function captureFailureDiagnostics/);
	assert.match(
		config,
		/afterTest:[\s\S]*?await captureFailureDiagnostics\(name\)/,
	);
	assert.match(config, /const hookDiagnosticDelay = 60_000/);
	assert.match(
		config,
		/beforeHook:[\s\S]*?setTimeout\([\s\S]*?captureFailureDiagnostics\(name\)[\s\S]*?hookDiagnosticDelay/,
	);
	assert.match(
		config,
		/afterHook:[\s\S]*?clearTimeout\(diagnostic\.timer\)[\s\S]*?await \(diagnostic\?\.capture \?\? captureFailureDiagnostics\(name\)\)/,
	);
});

test("diagnostic collection remains best effort", () => {
	assert.match(config, /screenshot-error\.txt/);
	assert.match(config, /page-error\.txt/);
	assert.match(config, /window\.location\.href/);
	assert.match(config, /document\.body\?\.innerText/);
	assert.match(config, /document\.documentElement\?\.outerHTML/);
});
