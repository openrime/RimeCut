import { expect, test } from "bun:test";
import { rustTestInvocation } from "./run-rust-logic-tests.mjs";

test("runs cargo directly on macOS", () => {
	expect(rustTestInvocation({ platform: "darwin", env: {} })).toEqual({
		command: "cargo",
		args: ["test", "-p", "time", "-p", "bridge", "--verbose"],
	});
});

test("pre-fetches Linux Cargo dependencies through the shared wrapper", () => {
	const invocation = rustTestInvocation({ platform: "linux", env: {} });
	expect(invocation.command).toBe("bash");
	expect(invocation.args[0]).toEndWith("run-rust-logic-tests-linux.sh");
	expect(invocation.args.slice(1)).toEqual([
		"test",
		"-p",
		"time",
		"-p",
		"bridge",
		"--verbose",
	]);
});

test("enters the Visual Studio developer environment on Windows", () => {
	const invocation = rustTestInvocation({
		platform: "win32",
		env: {
			ComSpec: "custom-cmd.exe",
			RIMECUT_VSDEVCMD: "C:\\BuildTools\\VsDevCmd.bat",
		},
	});
	expect(invocation.command).toBe("custom-cmd.exe");
	expect(invocation.developerCommand).toBe("C:\\BuildTools\\VsDevCmd.bat");
	expect(invocation.windowsVerbatimArguments).toBe(true);
	expect(invocation.args.at(-1)).toContain(
		'call "C:\\BuildTools\\VsDevCmd.bat" -no_logo && cargo test',
	);
});
