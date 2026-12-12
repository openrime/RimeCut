export async function setNativeInputDraft(
	input: WebdriverIO.Element,
	value: string,
): Promise<void> {
	await input.click();
	await browser.execute(
		(element, nextValue) => {
			element.focus();
			element.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
			const setter = Object.getOwnPropertyDescriptor(
				HTMLInputElement.prototype,
				"value",
			)?.set;
			if (!setter) throw new Error("Native DOM input setter unavailable");
			setter.call(element, nextValue);
			element.dispatchEvent(
				new InputEvent("input", {
					bubbles: true,
					inputType: "insertText",
					data: nextValue,
				}),
			);
		},
		input,
		value,
	);
	await browser.waitUntil(async () => (await input.getValue()) === value, {
		timeout: 10_000,
		timeoutMsg: "input did not retain its draft",
	});
}

export async function commitNativeInput(
	input: WebdriverIO.Element,
): Promise<void> {
	await browser.execute((element) => {
		let emitted = false;
		const observe = () => {
			emitted = true;
		};
		element.addEventListener("focusout", observe, { once: true });
		element.blur();
		element.removeEventListener("focusout", observe);
		if (!emitted)
			element.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
	}, input);
}
