import { Hero } from "@/components/landing/hero";
import { Header } from "@/components/header";
import { Footer } from "@/components/footer";
import type { Metadata } from "next";
import { SITE_URL } from "@/lib/site/brand";
import { LOCALES, type Locale } from "@/lib/i18n";
import { getServerFormatter } from "@/lib/i18n/server";

/**
 * Build the `alternates.languages` map for every supported locale, all
 * pointing at the same URL — RimeCut serves one canonical URL per page
 * and picks the language from the `rimecut-locale` cookie or
 * `Accept-Language`. This tells search engines the mapping without
 * introducing `/en/*` `/zh-CN/*` route prefixes.
 */
function buildLanguageAlternates(path: string): Partial<Record<Locale, string>> {
	const url = `${SITE_URL}${path}`;
	const alternates: Partial<Record<Locale, string>> = {};
	for (const loc of LOCALES) alternates[loc] = url;
	return alternates;
}

export async function generateMetadata(): Promise<Metadata> {
	const fmt = await getServerFormatter(["landing"]);
	return {
		title: fmt.format("landing.meta.title"),
		description: fmt.format("landing.meta.description"),
		alternates: {
			canonical: SITE_URL,
			languages: buildLanguageAlternates("/"),
		},
	};
}

export default async function Home() {
	return (
		<div>
			<Header />
			<Hero />
			<Footer />
		</div>
	);
}
