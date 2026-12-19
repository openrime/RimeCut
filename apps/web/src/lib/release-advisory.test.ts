import { expect, test } from "bun:test";
import { releaseOffer } from "./release-advisory";
const config = {
	endpoint: "https://example.test/latest.json",
	releaseBaseUrl: "https://example.test/releases/tag",
	platform: "windows-x86_64",
	builtAt: 1000,
};
const notice = {
	version: "0.1.15-abcdef12",
	tag: "daily-202612121200",
	pub_date: new Date(1001 * 1000).toISOString(),
	platforms: ["windows-x86_64"],
};

test("same-base hash identities use build time rather than lexical order", () => {
	expect(releaseOffer(notice, config, "0.1.15-ffffffff")?.version).toBe(
		notice.version,
	);
	expect(
		releaseOffer(
			{ ...notice, pub_date: new Date(999 * 1000).toISOString() },
			config,
			"0.1.15-00000000",
		),
	).toBeNull();
	expect(releaseOffer(notice, config, notice.version)).toBeNull();
	expect(releaseOffer(notice, config, "0.1.16-aaaa")).toBeNull();
	expect(releaseOffer(notice, config, "0.1.14-aaaa")).not.toBeNull();
});

test("release-page links are built from the distributor config; unsupported platforms never offer", () => {
	expect(
		releaseOffer({ ...notice, url: "file:///download.exe" }, config, "0.1.14")
			?.url,
	).toBe("https://example.test/releases/tag/daily-202612121200");
	expect(
		releaseOffer(
			{ ...notice, platforms: ["darwin-aarch64"] },
			config,
			"0.1.14",
		),
	).toBeNull();
	for (const bad of [
		{ ...notice, tag: "../../evil" },
		{ ...notice, version: "floating-main" },
		{ ...notice, pub_date: "invalid" },
		{ ...notice, platforms: null },
	])
		expect(() => releaseOffer(bad, config, "0.1.14")).toThrow();
});

test("only configured Windows releases with complete installer metadata offer installation", () => {
	const installConfig = {
		...config,
		downloadBaseUrl: "https://example.test/releases/download",
	};
	const ready = {
		...notice,
		tag: `v${notice.version}`,
		installers: {
			"windows-x86_64": {
				file: `RimeCut_${notice.version}_x64-setup.exe`,
				size: 1024,
				sha256: "a".repeat(64),
			},
		},
	};
	expect(releaseOffer(ready, installConfig, "0.1.14")?.canInstall).toBe(true);
	expect(releaseOffer(ready, config, "0.1.14")?.canInstall).toBe(false);
	expect(releaseOffer(notice, installConfig, "0.1.14")?.canInstall).toBe(false);
	expect(
		releaseOffer(
			ready,
			{ ...installConfig, endpoint: "http://example.test/latest.json" },
			"0.1.14",
		)?.canInstall,
	).toBe(false);
	expect(
		releaseOffer(
			ready,
			{
				...installConfig,
				endpoint: "http://example.test/latest.json",
				downloadBaseUrl: "http://example.test/releases/download",
				allowHttp: true,
			},
			"0.1.14",
		)?.canInstall,
	).toBe(true);
	expect(
		releaseOffer(
			ready,
			{
				...installConfig,
				endpoint: "https://example.test/latest.json",
				downloadBaseUrl: "http://example.test/releases/download",
				allowHttp: true,
			},
			"0.1.14",
		)?.canInstall,
	).toBe(false);
	expect(
		releaseOffer(
			{
				...notice,
				tag: "daily-202612121200",
				installers: {
					"windows-x86_64": {
						file: "RimeCut-Setup-x64-202612121200.exe",
						size: 1024,
						sha256: "a".repeat(64),
					},
				},
			},
			installConfig,
			"0.1.14",
		)?.canInstall,
	).toBe(true);
	for (const badFile of [
		"RimeCut-Setup-x64-202612121201.exe",
		"rimecut-cli-x64-202612121200.exe",
		"../RimeCut-Setup-x64-202612121200.exe",
	]) {
		expect(
			releaseOffer(
				{
					...notice,
					tag: "build-202612121200",
					installers: {
						"windows-x86_64": {
							file: badFile,
							size: 1024,
							sha256: "a".repeat(64),
						},
					},
				},
				installConfig,
				"0.1.14",
			)?.canInstall,
		).toBe(false);
	}
	expect(
		releaseOffer(
			{ ...ready, platforms: ["darwin-aarch64"] },
			{ ...installConfig, platform: "darwin-aarch64" },
			"0.1.14",
		)?.canInstall,
	).toBe(false);
	expect(
		releaseOffer(
			{
				...ready,
				installers: {
					"windows-x86_64": {
						...ready.installers["windows-x86_64"],
						sha256: "invalid",
					},
				},
			},
			installConfig,
			"0.1.14",
		)?.canInstall,
	).toBe(false);
});
