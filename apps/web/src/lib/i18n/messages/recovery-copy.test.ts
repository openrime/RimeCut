import { expect, test } from "bun:test";

test("Agent recovery diagnostics and retry labels are readable in Chinese and Japanese", async () => {
	const copies = await Promise.all(
		["zh-CN", "zh-TW", "ja"].map(async (locale) => {
			const bundle = await Bun.file(
				new URL(`./${locale}/editor.panels.json`, import.meta.url),
			).json();
			return {
				locale,
				recovery: bundle.agent.recovery as { error: string; retry: string },
			};
		}),
	);
	expect(copies).toMatchObject([
		{
			locale: "zh-CN",
			recovery: { error: "无法恢复 Agent 会话：{message}", retry: "重试" },
		},
		{
			locale: "zh-TW",
			recovery: { error: "無法復原 Agent 工作階段：{message}", retry: "重試" },
		},
		{
			locale: "ja",
			recovery: {
				error: "Agent セッションを復元できませんでした：{message}",
				retry: "再試行",
			},
		},
	]);
	for (const { recovery } of copies) {
		expect(recovery.error).not.toContain("?");
		expect(recovery.retry).not.toContain("?");
	}
});
