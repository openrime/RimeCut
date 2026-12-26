"use client";

import { Button } from "./ui/button";
import { useTheme } from "next-themes";
import { cn } from "@/utils/ui";
import { Moon02Icon, Sun03Icon } from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import { useT } from "@/lib/i18n";

interface ThemeToggleProps {
	className?: string;
	iconClassName?: string;
	onToggle?: (e: React.MouseEvent<HTMLButtonElement>) => void;
}

export function ThemeToggle({
	className,
	iconClassName,
	onToggle,
}: ThemeToggleProps) {
	const { resolvedTheme, setTheme } = useTheme();
	const t = useT("common");

	return (
		<Button
			size="icon"
			variant="ghost"
			className={cn("size-8", className)}
			onClick={(e) => {
				setTheme(resolvedTheme === "dark" ? "light" : "dark");
				onToggle?.(e);
			}}
		>
			{/* Theme classes keep the icons and labels stable during hydration. */}
			<HugeiconsIcon
				icon={Sun03Icon}
				aria-hidden="true"
				className={cn("hidden !size-[1.1rem] dark:block", iconClassName)}
			/>
			<HugeiconsIcon
				icon={Moon02Icon}
				aria-hidden="true"
				className={cn("!size-[1.1rem] dark:hidden", iconClassName)}
			/>
			<span className="sr-only dark:hidden">{t("theme.dark")}</span>
			<span className="sr-only hidden dark:inline">{t("theme.light")}</span>
		</Button>
	);
}
