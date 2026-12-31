const { parse } = require("acorn");

// Turbopack emits a NUL followed by ASCII 0 as the illegal template escape
// \00. Keep the decoder bytes out of the template printer until Next fixes it.
module.exports = function encodeProresWasm(source) {
	const program = parse(source, {
		ecmaVersion: "latest",
		sourceType: "module",
	});
	for (const statement of program.body) {
		if (statement.type !== "VariableDeclaration") continue;
		for (const { init } of statement.declarations) {
			if (init?.type !== "TemplateLiteral" || init.expressions.length) continue;
			const bytes = init.quasis[0].value.cooked;
			if (!bytes.startsWith("\x00asm") || !bytes.includes("\x000")) continue;
			const encoded = Buffer.from(bytes, "latin1").toString("base64");
			return (
				source.slice(0, init.start) +
				`globalThis.atob("${encoded}")` +
				source.slice(init.end)
			);
		}
	}
	return source;
};
