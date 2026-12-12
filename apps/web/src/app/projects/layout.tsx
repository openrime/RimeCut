import type { Metadata } from "next";
import type { ReactNode } from "react";
import { SITE_URL } from "@/lib/site/brand";
import { LOCALES, type Locale } from "@/lib/i18n";
import { getServerFormatter } from "@/lib/i18n/server";

/**
 * Server layout for `/projects`. The page itself is `"use client"` (needs
 * hooks and zustand stores), so we can't put `generateMetadata` on it.
 * This layout wraps the page just to attach SEO metadata that reads the
 * cookie-selected locale.
 */
export async function generateMetadata(): Promise<Metadata> {
	const fmt = await getServerFormatter(["projects"]);
	const languages: Partial<Record<Locale, string>> = {};
	for (const loc of LOCALES) languages[loc] = `${SITE_URL}/projects`;
	return {
		title: fmt.format("projects.meta.title"),
		description: fmt.format("projects.meta.description"),
		alternates: {
			canonical: `${SITE_URL}/projects`,
			languages,
		},
	};
}

export default function ProjectsLayout({ children }: { children: ReactNode }) {
	return children;
}
