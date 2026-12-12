"use client";

import { useMemo } from "react";
import Link from "next/link";
import { RiTwitterXLine } from "react-icons/ri";
import { FaGithub } from "react-icons/fa6";
import Image from "next/image";
import { DEFAULT_LOGO_URL } from "@/lib/site/brand";
import { SOCIAL_LINKS } from "@/lib/site/social";
import { useT } from "@/lib/i18n";

interface FooterLink {
	label: string;
	href: string;
}

export function Footer() {
	const t = useT("landing");
	const links = useMemo<FooterLink[]>(
		() => [
			{ label: t("nav.privacy"), href: "/privacy" },
			{ label: t("nav.terms_of_use"), href: "/terms" },
		],
		[t],
	);

	return (
		<footer className="bg-background border-t">
			<div className="mx-auto max-w-5xl px-8 py-10">
				<div className="mb-8 grid grid-cols-1 gap-12 md:grid-cols-2">
					<div className="max-w-sm md:col-span-1">
						<div className="mb-4 flex items-center justify-start gap-2">
							<Image
								src={DEFAULT_LOGO_URL}
								alt="RimeCut"
								width={24}
								height={24}
								className="rounded-lg"
							/>
							<span className="text-lg font-bold">RimeCut</span>
						</div>
						<p className="text-muted-foreground mb-5 text-sm md:text-left">
							{t("footer.tagline")}
						</p>
						<div className="flex justify-start gap-3">
							{SOCIAL_LINKS.github && (
								<Link
									href={SOCIAL_LINKS.github}
									className="text-muted-foreground hover:text-foreground transition-colors"
									target="_blank"
									rel="noopener noreferrer"
								>
									<FaGithub className="size-5" />
								</Link>
							)}
							{SOCIAL_LINKS.x && (
								<Link
									href={SOCIAL_LINKS.x}
									className="text-muted-foreground hover:text-foreground transition-colors"
									target="_blank"
									rel="noopener noreferrer"
								>
									<RiTwitterXLine className="size-5" />
								</Link>
							)}
						</div>
					</div>

					<div className="flex items-start justify-start gap-12 py-2">
						<div className="flex flex-col gap-2">
							<h3 className="text-foreground font-semibold">{t("footer.links_heading")}</h3>
							<ul className="space-y-2 text-sm">
								{links.map((link) => (
									<li key={link.href}>
										<Link
											href={link.href}
											className="text-muted-foreground hover:text-foreground transition-colors"
										>
											{link.label}
										</Link>
									</li>
								))}
							</ul>
						</div>
					</div>
				</div>

				<div className="flex flex-col items-start justify-between gap-4 pt-2 md:flex-row">
					<div className="text-muted-foreground flex items-center gap-4 text-sm">
						<span>{t("footer.copyright", { year: new Date().getFullYear() })}</span>
					</div>
				</div>
			</div>
		</footer>
	);
}
