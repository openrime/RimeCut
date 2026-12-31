import { ThemeProvider } from "next-themes";
import Script from "next/script";
import "./globals.css";
import { Toaster } from "../components/ui/sonner";
import { TooltipProvider } from "../components/ui/tooltip";
import { baseMetaData } from "./metadata";
import { BotIdClient } from "botid/client";
import { webEnv } from "@/lib/env/web";
import { Inter } from "next/font/google";
import { I18nBootstrap } from "@/lib/i18n/bootstrap-client";
import { getServerLocaleState } from "@/lib/i18n/server";
import {
	CRITICAL_NAMESPACES,
	FALLBACK_CHAIN,
	loadLocaleWithFallback,
} from "@/lib/i18n";

const siteFont = Inter({ subsets: ["latin"], variable: "--font-inter" });

export const metadata = baseMetaData;

const protectedRoutes = [
	{
		path: "/api/ai/chat",
		method: "POST",
	},
	{
		path: "/api/genai/proxy",
		method: "POST",
	},
];

export default async function RootLayout({
	children,
}: Readonly<{
	children: React.ReactNode;
}>) {
	const { locale, localePreference } = await getServerLocaleState();
	// Load the base namespaces server-side so the very first paint of every
	// page renders in the user's language rather than in raw keys.
	const bundles = await loadLocaleWithFallback(
		locale,
		CRITICAL_NAMESPACES,
		FALLBACK_CHAIN[locale],
	);

	return (
		<html lang={locale} suppressHydrationWarning className={siteFont.variable}>
			<head>
				<BotIdClient protect={protectedRoutes} />
				{process.env.NODE_ENV === "development" && (
					<>
						<Script
							src="//unpkg.com/react-scan/dist/auto.global.js"
							crossOrigin="anonymous"
							strategy="beforeInteractive"
						/>
					</>
				)}
			</head>
			<body className="font-sans antialiased" suppressHydrationWarning>
				<I18nBootstrap
					ssrLocale={locale}
					ssrLocalePreference={localePreference}
					ssrBundles={bundles}
				>
					<ThemeProvider
						attribute="class"
						defaultTheme="system"
						disableTransitionOnChange={true}
					>
						<TooltipProvider>
							<Toaster />
							<Script
								src="https://cdn.databuddy.cc/databuddy.js"
								strategy="afterInteractive"
								async
								data-client-id="UP-Wcoy5arxFeK7oyjMMZ"
								data-disabled={webEnv.NODE_ENV === "development"}
								data-track-attributes={false}
								data-track-errors={true}
								data-track-outgoing-links={false}
								data-track-web-vitals={false}
								data-track-sessions={false}
							/>
							{children}
						</TooltipProvider>
					</ThemeProvider>
				</I18nBootstrap>
			</body>
		</html>
	);
}
