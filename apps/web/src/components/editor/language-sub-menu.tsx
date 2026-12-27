"use client";

import {
	DropdownMenuRadioGroup,
	DropdownMenuRadioItem,
	DropdownMenuSeparator,
	DropdownMenuSub,
	DropdownMenuSubContent,
	DropdownMenuSubTrigger,
} from "../ui/dropdown-menu";
import { HugeiconsIcon } from "@hugeicons/react";
import { GlobalSearchIcon } from "@hugeicons/core-free-icons";
import {
	LOCALES,
	LOCALE_LABELS,
	SYSTEM_LOCALE_PREFERENCE,
	isSupportedLocalePreference,
	useLocalePreference,
	useSetLocale,
	useT,
} from "@/lib/i18n";
import { usePreferencesStore } from "@/stores/preferences-store";

export function LanguageMenuRadioGroup() {
	const t = useT("common");
	const localePreference = useLocalePreference();
	const setProviderLocale = useSetLocale();
	const setStoreLocale = usePreferencesStore((s) => s.setLocale);

	return (
		<DropdownMenuRadioGroup
			value={localePreference}
			onValueChange={(next) => {
				if (!isSupportedLocalePreference(next)) return;
				// The provider setter resolves `"system"` against the host
				// environment, loads the required bundles, updates the React
				// tree, and persists the preference; the store setter keeps
				// Zustand's slice aligned for non-React listeners.
				void setProviderLocale(next);
				setStoreLocale(next);
			}}
		>
			<DropdownMenuRadioItem value={SYSTEM_LOCALE_PREFERENCE}>
				{t("language.follow_system")}
			</DropdownMenuRadioItem>
			<DropdownMenuSeparator />
			{LOCALES.map((code) => (
				<DropdownMenuRadioItem key={code} value={code}>
					{LOCALE_LABELS[code]}
				</DropdownMenuRadioItem>
			))}
		</DropdownMenuRadioGroup>
	);
}

export function LanguageSubMenu() {
	const t = useT("common");

	return (
		<DropdownMenuSub>
			<DropdownMenuSubTrigger>
				<HugeiconsIcon icon={GlobalSearchIcon} className="mr-2 size-4" />
				{t("language.label")}
			</DropdownMenuSubTrigger>
			<DropdownMenuSubContent className="z-100">
				<LanguageMenuRadioGroup />
			</DropdownMenuSubContent>
		</DropdownMenuSub>
	);
}
