/** Restore the real UI after a failed export assertion without hiding the failure. */
export async function dismissExportDialog() {
	const cancel = await $('[data-testid="export-cancel-button"]');
	if (await cancel.isExisting()) {
		await cancel.click();
		await cancel.waitForExist({ reverse: true, timeout: 30000 });
	}
	const confirm = await $('[data-testid="export-confirm-button"]');
	if (!(await confirm.isExisting())) return;
	await browser.keys("Escape");
	await confirm.waitForExist({ reverse: true, timeout: 10000 });
}
