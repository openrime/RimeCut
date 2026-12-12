"use client";

import { createContext, useContext } from "react";
import type { PluginHost } from "./types";

export const PluginHostContext = createContext<PluginHost | null>(null);

export function usePluginHost(): PluginHost {
	const ctx = useContext(PluginHostContext);
	if (!ctx) {
		throw new Error(
			"usePluginHost() must be called inside a <PluginHostProvider>",
		);
	}
	return ctx;
}
