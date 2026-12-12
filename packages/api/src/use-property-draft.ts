"use client";

import { useReducer, useRef } from "react";

// ── Inlined math utilities (no host dependency) ─────────────────────────

export function getFractionDigitsForStep(step: number): number {
	const s = step.toString().toLowerCase();
	if (s.includes("e-")) {
		return Number(s.split("e-")[1] ?? 0);
	}
	const [, frac = ""] = s.split(".");
	return frac.length;
}

export function snapToStep(value: number, step: number): number {
	if (step <= 0) return value;
	const snapped = Math.round(value / step) * step;
	return Number(snapped.toFixed(getFractionDigitsForStep(step)));
}

export function formatNumberForDisplay({
	value,
	fractionDigits,
	minFractionDigits = 0,
	maxFractionDigits = 6,
}: {
	value: number;
	fractionDigits?: number;
	minFractionDigits?: number;
	maxFractionDigits?: number;
}): string {
	const maxFd = Math.max(0, fractionDigits ?? maxFractionDigits);
	const minFd = Math.min(Math.max(0, fractionDigits ?? minFractionDigits), maxFd);
	const fixedValue = value.toFixed(maxFd);

	if (maxFd === 0) {
		return Number(fixedValue) === 0 ? "0" : fixedValue;
	}

	const [integerPart, fractionPart = ""] = fixedValue.split(".");
	const normalizedInt = Number(fixedValue) === 0 ? "0" : integerPart;
	let trimmed = fractionPart;

	while (trimmed.length > minFd && trimmed.endsWith("0")) {
		trimmed = trimmed.slice(0, -1);
	}

	return trimmed ? `${normalizedInt}.${trimmed}` : normalizedInt;
}

// ── Safe math expression evaluator (no eval) ────────────────────────────

function evaluateMathExpression(input: string): number | null {
	const sanitized = input.trim();
	if (!/^[\d.\s+\-*/()]+$/.test(sanitized)) return null;
	try {
		return parseExpr(sanitized, { pos: 0 });
	} catch {
		return null;
	}
}

function parseExpr(input: string, state: { pos: number }): number {
	let result = parseTerm(input, state);
	while (state.pos < input.length) {
		skipWhitespace(input, state);
		const ch = input[state.pos];
		if (ch === "+") {
			state.pos++;
			result += parseTerm(input, state);
		} else if (ch === "-") {
			state.pos++;
			result -= parseTerm(input, state);
		} else {
			break;
		}
	}
	return result;
}

function parseTerm(input: string, state: { pos: number }): number {
	let result = parseFactor(input, state);
	while (state.pos < input.length) {
		skipWhitespace(input, state);
		const ch = input[state.pos];
		if (ch === "*") {
			state.pos++;
			result *= parseFactor(input, state);
		} else if (ch === "/") {
			state.pos++;
			const divisor = parseFactor(input, state);
			if (divisor === 0) throw new Error("division by zero");
			result /= divisor;
		} else {
			break;
		}
	}
	return result;
}

function parseFactor(input: string, state: { pos: number }): number {
	skipWhitespace(input, state);
	if (input[state.pos] === "(") {
		state.pos++;
		const result = parseExpr(input, state);
		skipWhitespace(input, state);
		if (input[state.pos] === ")") state.pos++;
		return result;
	}
	// Handle negative numbers
	let sign = 1;
	if (input[state.pos] === "-") {
		sign = -1;
		state.pos++;
		skipWhitespace(input, state);
	}
	const start = state.pos;
	while (
		state.pos < input.length &&
		(/\d/.test(input[state.pos]) || input[state.pos] === ".")
	) {
		state.pos++;
	}
	if (start === state.pos) throw new Error("expected number");
	return sign * Number(input.slice(start, state.pos));
}

function skipWhitespace(input: string, state: { pos: number }): void {
	while (state.pos < input.length && input[state.pos] === " ") {
		state.pos++;
	}
}

function looksLikeExpression(input: string): boolean {
	const trimmed = input.trim();
	if (!trimmed) return false;
	if (/[+*/]/.test(input)) return true;
	const minusIndex = trimmed.indexOf("-");
	return minusIndex > 0;
}

// ── usePropertyDraft hook ───────────────────────────────────────────────

export function usePropertyDraft<T>({
	displayValue: sourceDisplay,
	parse,
	onPreview,
	onCommit,
	supportsExpressions = true,
}: {
	displayValue: string;
	parse: (input: string) => T | null;
	onPreview: (value: T) => void;
	onCommit: () => void;
	supportsExpressions?: boolean;
}) {
	const [, forceRender] = useReducer(
		(renderVersion: number) => renderVersion + 1,
		0,
	);
	const isEditing = useRef(false);
	const draft = useRef("");

	return {
		displayValue: isEditing.current ? draft.current : sourceDisplay,
		scrubTo: (value: number) => {
			const parsed = parse(String(value));
			if (parsed !== null) onPreview(parsed);
		},
		commitScrub: onCommit,
		onFocus: () => {
			isEditing.current = true;
			draft.current = sourceDisplay;
			forceRender();
		},
		onChange: (event: { target: { value: string } }) => {
			draft.current = event.target.value;
			forceRender();

			const parsed = parse(event.target.value);
			if (parsed !== null) {
				onPreview(parsed);
			}
		},
		onBlur: () => {
			if (supportsExpressions && looksLikeExpression(draft.current)) {
				const evaluated = evaluateMathExpression(draft.current);
				if (evaluated !== null) {
					const parsed = parse(String(evaluated));
					if (parsed !== null) onPreview(parsed);
				}
			}
			onCommit();
			isEditing.current = false;
			draft.current = "";
			forceRender();
		},
	};
}
