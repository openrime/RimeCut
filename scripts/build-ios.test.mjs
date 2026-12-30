import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { buildIos, prepareIosFrameworks } from "./build-ios.mjs";

async function fixture(run) {
	const root = await mkdtemp(path.join(os.tmpdir(), "rimecut-ios-"));
	try {
		await run(root);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
}

async function plugin(
	stage,
	{
		id = "org.example.codec",
		library = "native_codec",
		platforms = ["ios"],
		artifact,
	} = {},
) {
	const root = path.join(stage, id);
	await mkdir(path.join(root, "dist", "native"), { recursive: true });
	await writeFile(
		path.join(root, "dist", "native", `lib${library}.dylib`),
		"fixture-native-bytes",
	);
	await writeFile(
		path.join(root, "package.json"),
		JSON.stringify({
			"rimecut-plugin": { id, ...(platforms && { platforms }) },
			"rimecut-native": {
				artifact: artifact ?? `./dist/native/{prefix}${library}.{ext}`,
			},
		}),
	);
}

test("packages manifest-owned libraries as frameworks and passes them to Xcode generation and build", async () =>
	fixture(async (root) => {
		const stage = path.join(
			root,
			"apps",
			"tauri",
			"src-tauri",
			"resources",
			"plugins",
		);
		await plugin(stage);
		await plugin(stage, {
			id: "org.example.format",
			library: "private_format",
			platforms: null,
		});
		await plugin(stage, {
			id: "org.example.windows",
			library: "windows_only",
			platforms: ["windows"],
		});
		const calls = [];
		const run = (command, args, options) => {
			calls.push({ command, args, options });
			if (args[0] === "lipo") return "arm64\n";
			if (args[0] === "vtool") return "platform IOS\n";
			if (args[0] === "otool")
				return `${args[2]}:\n\t/usr/lib/libSystem.B.dylib (compatibility version 1.0.0)\n\t@rpath/libprivate_format.dylib (compatibility version 1.0.0)`;
			return "";
		};
		await buildIos({
			root,
			platform: "darwin",
			env: { APPLE_DEVELOPMENT_TEAM: "test-team" },
			args: ["--debug"],
			run,
		});
		const configPath = path.join(
			root,
			".stage",
			"ios-frameworks",
			"aarch64",
			"tauri.ios.plugins.json",
		);
		const config = JSON.parse(await readFile(configPath, "utf8"));
		assert.equal(config.bundle.iOS.frameworks.length, 2);
		assert.equal(config.bundle.iOS.minimumSystemVersion, "14.0");
		assert.equal(config.bundle.resources["resources/plugins/"], null);
		const resources = Object.keys(config.bundle.resources).find(
			(key) => config.bundle.resources[key] === "plugins/",
		);
		assert.equal(
			JSON.parse(
				await readFile(
					path.join(resources, "org.example.codec/package.json"),
					"utf8",
				),
			)["rimecut-plugin"].id,
			"org.example.codec",
		);
		await assert.rejects(
			readFile(
				path.join(
					resources,
					"org.example.codec/dist/native/libnative_codec.dylib",
				),
			),
			/ENOENT/,
		);
		assert.equal(
			await readFile(
				path.join(stage, "org.example.codec/dist/native/libnative_codec.dylib"),
				"utf8",
			),
			"fixture-native-bytes",
		);
		assert(
			calls.some(
				(call) =>
					call.args.includes("-change") &&
					call.args.includes("@rpath/private_format.framework/private_format"),
			),
		);
		for (const framework of config.bundle.iOS.frameworks) {
			const name = path.basename(framework, ".framework");
			assert.equal(
				await readFile(path.join(framework, name), "utf8"),
				"fixture-native-bytes",
			);
			assert.match(
				await readFile(path.join(framework, "Info.plist"), "utf8"),
				/FMWK/,
			);
			assert.match(
				await readFile(path.join(framework, "Info.plist"), "utf8"),
				/<string>14\.0<\/string>/,
			);
			assert(
				calls.some((call) =>
					call.args.includes(`@rpath/${name}.framework/${name}`),
				),
			);
		}
		const host = calls.filter((call) => call.command === process.execPath);
		assert.deepEqual(
			host.map((call) => call.args.slice(1, 3)),
			[
				["ios", "init"],
				["ios", "build"],
			],
		);
		assert(
			host.every(
				(call) =>
					call.args.includes(configPath) &&
					call.options.env.TAURI_ENV_PLATFORM === "ios",
			),
		);
		assert.equal(host[0].options.env.APPLE_DEVELOPMENT_TEAM, "test-team");
		assert(
			host[1].args.includes("aarch64") && host[1].args.includes("--debug"),
		);
	}));

test("zero optional providers still builds and simulator targets remain distinct", async () =>
	fixture(async (root) => {
		const calls = [];
		await buildIos({
			root,
			platform: "darwin",
			env: { RIMECUT_IOS_TARGET: "aarch64-sim" },
			run: (...args) => {
				calls.push(args);
				return "";
			},
		});
		const config = JSON.parse(
			await readFile(
				path.join(
					root,
					".stage/ios-frameworks/aarch64-sim/tauri.ios.plugins.json",
				),
				"utf8",
			),
		);
		assert.deepEqual(config.bundle.iOS.frameworks, []);
		assert(calls.at(-1)[1].includes("aarch64-sim"));
	}));

test("rejects a device/simulator mismatch, missing binary and duplicate framework names", async () =>
	fixture(async (root) => {
		const stage = path.join(root, "plugins");
		await plugin(stage);
		const opts = {
			stageDirectory: stage,
			outputDirectory: path.join(root, "frameworks"),
			run: (_command, args) =>
				args[0] === "lipo" ? "arm64" : "platform IOSSIMULATOR",
		};
		await assert.rejects(prepareIosFrameworks(opts), /does not match target/);
		await assert.rejects(
			prepareIosFrameworks({ ...opts, target: "no-target" }),
			/Unsupported/,
		);
		await plugin(stage, { id: "other.codec" });
		opts.run = (_command, args) =>
			args[0] === "lipo" ? "arm64" : "platform IOS";
		await assert.rejects(prepareIosFrameworks(opts), /duplicate/);
		await rm(path.join(stage, "other.codec"), { recursive: true });
		await rm(
			path.join(
				stage,
				"org.example.codec",
				"dist",
				"native",
				"libnative_codec.dylib",
			),
		);
		await assert.rejects(prepareIosFrameworks(opts), /ENOENT/);
	}));

test("rejects escaped artifacts and propagates install-name failures", async () =>
	fixture(async (root) => {
		const stage = path.join(root, "plugins");
		const outside = path.join(root, "outside.dylib");
		await writeFile(outside, "unowned");
		await plugin(stage, { artifact: "../../outside.dylib" });
		const opts = {
			stageDirectory: stage,
			outputDirectory: path.join(root, "frameworks"),
			run: (_command, args) => (args[0] === "lipo" ? "arm64" : "platform IOS"),
		};
		await assert.rejects(prepareIosFrameworks(opts), /escapes/);
		await plugin(stage);
		opts.run = (_command, args) => {
			if (args[0] === "install_name_tool")
				throw new Error("install-name failure");
			return args[0] === "lipo" ? "arm64" : "platform IOS";
		};
		await assert.rejects(prepareIosFrameworks(opts), /install-name failure/);
	}));

test("fails clearly before attempting an unsupported host or mismatched CLI target", async () => {
	await assert.rejects(buildIos({ platform: "win32" }), /macOS/);
	await assert.rejects(
		buildIos({ platform: "darwin", env: {}, args: ["--target", "x86_64"] }),
		/RIMECUT_IOS_TARGET/,
	);
});

test("the existing Tauri iOS package entry remains a debug build", async () => {
	const packageJson = JSON.parse(
		await readFile(
			path.join(import.meta.dirname, "..", "apps/tauri/package.json"),
			"utf8",
		),
	);
	assert.match(packageJson.scripts["ios:build"], /build-ios\.mjs --debug/);
});

test("preserves host-owned iOS frameworks and rejects identity conflicts", async () =>
	fixture(async (root) => {
		const appConfig = path.join(root, "apps/tauri/src-tauri");
		await mkdir(appConfig, { recursive: true });
		await writeFile(
			path.join(appConfig, "tauri.conf.json"),
			JSON.stringify({
				bundle: { iOS: { frameworks: ["Existing.framework"] } },
			}),
		);
		const stage = path.join(appConfig, "resources/plugins");
		await plugin(stage, { id: "org.example.codec" });
		const run = (_command, args) => {
			if (args[0] === "lipo") return "arm64";
			if (args[0] === "vtool") return "platform IOS";
			if (args[0] === "otool")
				return "codec:\n\t/usr/lib/libSystem.B.dylib (compatibility version 1.0.0)";
			return "";
		};
		await buildIos({ root, platform: "darwin", run });
		const generated = JSON.parse(
			await readFile(
				path.join(root, ".stage/ios-frameworks/aarch64/tauri.ios.plugins.json"),
				"utf8",
			),
		);
		assert.deepEqual(generated.bundle.iOS.frameworks, [
			"Existing.framework",
			path.join(root, ".stage/ios-frameworks/aarch64/native_codec.framework"),
		]);
		await writeFile(
			path.join(appConfig, "tauri.conf.json"),
			JSON.stringify({
				bundle: { iOS: { frameworks: ["native_codec.framework"] } },
			}),
		);
		await assert.rejects(
			buildIos({ root, platform: "darwin", run }),
			/Conflicting iOS framework identity/,
		);
		await writeFile(
			path.join(appConfig, "tauri.conf.json"),
			JSON.stringify({ bundle: { iOS: { frameworks: "Existing.framework" } } }),
		);
		await assert.rejects(
			buildIos({ root, platform: "darwin", run }),
			/tauri.conf.json bundle.iOS.frameworks must be an array/,
		);
	}));

test("fails closed for a non-system dylib dependency absent from the staged manifests", async () =>
	fixture(async (root) => {
		const stage = path.join(root, "plugins");
		await plugin(stage);
		await assert.rejects(
			prepareIosFrameworks({
				stageDirectory: stage,
				outputDirectory: path.join(root, "frameworks"),
				run: (_command, args) => {
					if (args[0] === "lipo") return "arm64";
					if (args[0] === "vtool") return "platform IOS";
					if (args[0] === "otool")
						return "test:\n\t@rpath/libmissing.dylib (compatibility version 1.0.0)";
					return "";
				},
			}),
			/unbundled dependency/,
		);
	}));
