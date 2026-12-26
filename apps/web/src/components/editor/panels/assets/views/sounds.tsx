"use client";

import { useT } from "@/lib/i18n";
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
	DialogTrigger,
} from "@/components/ui/dialog";
import {
	DropdownMenu,
	DropdownMenuCheckboxItem,
	DropdownMenuContent,
	DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
	Popover,
	PopoverContent,
	PopoverTrigger,
} from "@/components/ui/popover";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Separator } from "@/components/ui/separator";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useInfiniteScroll } from "@/hooks/use-infinite-scroll";
import { useSoundSearch } from "@/hooks/use-sound-search";
import { useSoundsStore } from "@/stores/sounds-store";
import { useFreesoundSettingsStore } from "@/stores/freesound-settings-store";
import {
	FreesoundApiKeyMissingError,
	searchFreesoundEffects,
} from "@/lib/sounds/freesound";
import { useDownloadTracker } from "@/stores/download-tracker";
import { freesoundDownloadKey } from "@/lib/sounds/insert";
import { Spinner } from "@/components/ui/spinner";
import type { SavedSound, SoundEffect } from "@/lib/sounds/types";
import { cn } from "@/utils/ui";
import {
	FavouriteIcon,
	FilterMailIcon,
	PauseIcon,
	PlayIcon,
	PlusSignIcon,
	Settings01Icon,
} from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";

export function SoundsView() {
	const t = useT("editor.panels");
	return (
		<div className="flex h-full flex-col">
			<Tabs defaultValue="sound-effects" className="flex h-full flex-col">
				<div className="px-3 pt-4 pb-0">
					<TabsList>
						<TabsTrigger value="sound-effects">
							{t("assets.sounds.tabs.effects")}
						</TabsTrigger>
						<TabsTrigger value="saved">
							{t("assets.sounds.tabs.saved")}
						</TabsTrigger>
					</TabsList>
				</div>
				<Separator className="my-4" />
				<TabsContent
					value="sound-effects"
					className="mt-0 flex min-h-0 flex-1 flex-col p-5 pt-0"
				>
					<SoundEffectsView />
				</TabsContent>
				<TabsContent
					value="saved"
					className="mt-0 flex min-h-0 flex-1 flex-col p-5 pt-0"
				>
					<SavedSoundsView />
				</TabsContent>
			</Tabs>
		</div>
	);
}

function SoundEffectsView() {
	const t = useT("editor.panels");
	const {
		topSoundEffects,
		isLoading,
		error,
		searchQuery,
		setSearchQuery,
		scrollPosition,
		setScrollPosition,
		loadSavedSounds,
		showCommercialOnly,
		toggleCommercialFilter,
		hasLoaded,
		setTopSoundEffects,
		setLoading,
		setError,
		setHasLoaded,
		setCurrentPage,
		setHasNextPage,
		setTotalCount,
	} = useSoundsStore();
	const apiKey = useFreesoundSettingsStore((s) => s.apiKey);
	const {
		results: searchResults,
		isLoading: isSearching,
		error: searchError,
		loadMore,
		hasNextPage,
		isLoadingMore,
	} = useSoundSearch({
		query: searchQuery,
		commercialOnly: showCommercialOnly,
	});

	const [playingId, setPlayingId] = useState<number | null>(null);
	const [audioElement, setAudioElement] = useState<HTMLAudioElement | null>(
		null,
	);

	const { scrollAreaRef, handleScroll } = useInfiniteScroll({
		onLoadMore: loadMore,
		hasMore: hasNextPage,
		isLoading: isLoadingMore || isSearching,
	});

	useEffect(() => {
		loadSavedSounds();
	}, [loadSavedSounds]);

	// Top-sounds fetch. Rekey on (apiKey, commercialOnly) so switching keys
	// or toggling the license filter refreshes the browse view. `hasLoaded`
	// is reset by these dependency changes via `setHasLoaded({loaded:false})`
	// so we intentionally guard on it INSIDE the effect, not in deps.
	useEffect(() => {
		if (hasLoaded) return;
		if (!apiKey.trim()) {
			// No key → nothing to load. Not an error: the empty-state banner
			// prompts the user to open the settings popover.
			return;
		}

		const controller = new AbortController();
		let ignore = false;

		(async () => {
			try {
				setLoading({ loading: true });
				setError({ error: null });
				const data = await searchFreesoundEffects({
					apiKey,
					pageSize: 50,
					sort: "downloads",
					commercialOnly: showCommercialOnly,
					signal: controller.signal,
				});
				if (ignore) return;

				setTopSoundEffects({ sounds: data.results });
				setHasLoaded({ loaded: true });
				setCurrentPage({ page: 1 });
				setHasNextPage({ hasNext: !!data.next });
				setTotalCount({ count: data.count });
			} catch (err) {
				if (ignore || (err as Error).name === "AbortError") return;
				if (err instanceof FreesoundApiKeyMissingError) return;
				console.error("Failed to fetch top sounds:", err);
				setError({
					error:
						err instanceof Error ? err.message : t("assets.sounds.load_failed"),
				});
			} finally {
				if (!ignore) setLoading({ loading: false });
			}
		})();

		return () => {
			ignore = true;
			controller.abort();
		};
	}, [
		apiKey,
		showCommercialOnly,
		hasLoaded,
		setTopSoundEffects,
		setLoading,
		setError,
		setHasLoaded,
		setCurrentPage,
		setHasNextPage,
		setTotalCount,
		t,
	]);

	// Toggling the license filter or swapping the API key invalidates the
	// cached browse list. Flip `hasLoaded` back so the fetch effect above
	// runs again with the new inputs.
	// biome-ignore lint/correctness/useExhaustiveDependencies: apiKey and showCommercialOnly intentionally trigger cache invalidation.
	useEffect(() => {
		setHasLoaded({ loaded: false });
	}, [apiKey, showCommercialOnly, setHasLoaded]);

	useEffect(() => {
		if (!scrollAreaRef.current || scrollPosition <= 0) {
			return;
		}

		const restoreScrollPosition = () => {
			scrollAreaRef.current?.scrollTo({ top: scrollPosition });
		};

		const timeoutId = setTimeout(restoreScrollPosition, 100, {});

		return () => clearTimeout(timeoutId);
	}, [scrollPosition, scrollAreaRef]);

	const handleScrollWithPosition = ({
		currentTarget,
	}: React.UIEvent<HTMLDivElement>) => {
		const { scrollTop } = currentTarget;
		setScrollPosition({ position: scrollTop });
		handleScroll({ currentTarget } as React.UIEvent<HTMLDivElement>);
	};

	const displayedSounds = searchQuery ? searchResults : topSoundEffects;

	const playSound = ({ sound }: { sound: SoundEffect }) => {
		if (playingId === sound.id) {
			audioElement?.pause();
			setPlayingId(null);
			return;
		}

		audioElement?.pause();

		if (sound.previewUrl) {
			const audio = new Audio(sound.previewUrl);
			audio.addEventListener("ended", () => {
				setPlayingId(null);
			});
			audio.addEventListener("error", () => {
				setPlayingId(null);
			});
			audio.play().catch((error) => {
				console.error("Failed to play sound preview:", error);
				setPlayingId(null);
			});

			setAudioElement(audio);
			setPlayingId(sound.id);
		}
	};

	const noApiKey = !apiKey.trim();
	const activeError = searchQuery ? searchError : error;

	return (
		<div className="mt-1 flex h-full flex-col gap-5">
			<div className="flex items-center gap-3">
				<Input
					placeholder={t("assets.sounds.effects.search_placeholder")}
					className="w-full"
					containerClassName="w-full"
					value={searchQuery}
					onChange={({ currentTarget }) =>
						setSearchQuery({ query: currentTarget.value })
					}
					showClearIcon
					onClear={() => setSearchQuery({ query: "" })}
				/>
				<DropdownMenu>
					<DropdownMenuTrigger asChild>
						<Button
							variant="text"
							size="icon"
							className={cn(showCommercialOnly && "text-primary")}
							aria-label={t("assets.sounds.effects.filter_tooltip")}
							title={t("assets.sounds.effects.filter_tooltip")}
						>
							<HugeiconsIcon icon={FilterMailIcon} />
						</Button>
					</DropdownMenuTrigger>
					<DropdownMenuContent align="end" className="w-56">
						<DropdownMenuCheckboxItem
							checked={showCommercialOnly}
							onCheckedChange={() => toggleCommercialFilter()}
						>
							{t("assets.sounds.effects.filter_commercial_only")}
						</DropdownMenuCheckboxItem>
						<div className="text-muted-foreground px-2 py-1.5 text-xs">
							{showCommercialOnly
								? t("assets.sounds.effects.filter_commercial_desc")
								: t("assets.sounds.effects.filter_all_desc")}
						</div>
					</DropdownMenuContent>
				</DropdownMenu>
				<FreesoundApiKeyPopover />
			</div>

			{noApiKey && (
				<div className="border-border/60 bg-accent/40 flex flex-col gap-1 rounded-md border p-3 text-xs">
					<p className="text-foreground font-medium">
						{t("assets.sounds.api_key.required_title")}
					</p>
					<p className="text-muted-foreground">
						{t("assets.sounds.api_key.required_body_prefix")}
						<a
							href="https://freesound.org/apiv2/apply/"
							target="_blank"
							rel="noreferrer"
							className="text-primary underline"
						>
							{t("assets.sounds.api_key.required_body_link")}
						</a>
						{t("assets.sounds.api_key.required_body_suffix")}
					</p>
				</div>
			)}

			{activeError && !noApiKey && (
				<div className="border-destructive/30 bg-destructive/10 text-destructive rounded-md border p-3 text-xs">
					{activeError}
				</div>
			)}

			<div className="relative h-full overflow-hidden">
				<ScrollArea
					className="h-full flex-1"
					ref={scrollAreaRef}
					onScrollCapture={handleScrollWithPosition}
				>
					<div className="flex flex-col gap-4">
						{isLoading && !searchQuery && (
							<div className="text-muted-foreground text-sm">
								{t("assets.sounds.effects.loading")}
							</div>
						)}
						{isSearching && searchQuery && (
							<div className="text-muted-foreground text-sm">
								{t("assets.sounds.effects.searching")}
							</div>
						)}
						{displayedSounds.map((sound) => (
							<AudioItem
								key={sound.id}
								sound={sound}
								isPlaying={playingId === sound.id}
								onPlay={playSound}
							/>
						))}
						{!isLoading &&
							!isSearching &&
							!noApiKey &&
							displayedSounds.length === 0 && (
								<div className="text-muted-foreground text-sm">
									{searchQuery
										? t("assets.sounds.effects.empty_search")
										: t("assets.sounds.effects.empty_no_search")}
								</div>
							)}
						{isLoadingMore && (
							<div className="text-muted-foreground py-4 text-center text-sm">
								{t("assets.sounds.effects.loading_more")}
							</div>
						)}
					</div>
				</ScrollArea>
			</div>
		</div>
	);
}

function FreesoundApiKeyPopover() {
	const t = useT("editor.panels");
	const apiKey = useFreesoundSettingsStore((s) => s.apiKey);
	const setApiKey = useFreesoundSettingsStore((s) => s.setApiKey);
	const clearApiKey = useFreesoundSettingsStore((s) => s.clearApiKey);
	const [draft, setDraft] = useState(apiKey);
	const [open, setOpen] = useState(false);
	const [showKey, setShowKey] = useState(false);

	// Sync draft when the popover opens so it reflects any external change
	// (e.g. cleared via `clearApiKey` elsewhere) but doesn't stomp typing.
	useEffect(() => {
		if (open) setDraft(apiKey);
	}, [open, apiKey]);

	const handleSave = () => {
		setApiKey(draft.trim());
		setOpen(false);
	};

	const handleClear = () => {
		clearApiKey();
		setDraft("");
	};

	return (
		<Popover open={open} onOpenChange={setOpen}>
			<PopoverTrigger asChild>
				<Button
					variant="text"
					size="icon"
					className={cn(apiKey ? "text-primary" : "text-muted-foreground")}
					aria-label={t("assets.sounds.api_key.tooltip")}
					title={t("assets.sounds.api_key.tooltip")}
				>
					<HugeiconsIcon icon={Settings01Icon} />
				</Button>
			</PopoverTrigger>
			<PopoverContent align="end" className="w-80 space-y-3">
				<div className="space-y-1">
					<p className="text-sm font-medium">
						{t("assets.sounds.api_key.popover_title")}
					</p>
					<p className="text-muted-foreground text-xs">
						{t("assets.sounds.api_key.popover_description")}
					</p>
				</div>
				<div className="space-y-1.5">
					<Label htmlFor="freesound-api-key" className="text-xs">
						{t("assets.sounds.api_key.popover_label")}
					</Label>
					<Input
						id="freesound-api-key"
						size="sm"
						type="password"
						placeholder={t("assets.sounds.api_key.popover_placeholder")}
						value={draft}
						showPassword={showKey}
						onShowPasswordChange={setShowKey}
						showClearIcon
						onClear={() => setDraft("")}
						onChange={(e) => setDraft(e.target.value)}
						onKeyDown={(e) => {
							if (e.key === "Enter") {
								e.preventDefault();
								handleSave();
							}
						}}
					/>
				</div>
				<p className="text-muted-foreground text-xs">
					{t("assets.sounds.api_key.popover_get_prefix")}
					<a
						href="https://freesound.org/apiv2/apply/"
						target="_blank"
						rel="noreferrer"
						className="text-primary underline"
					>
						{t("assets.sounds.api_key.popover_get_link")}
					</a>
					.
				</p>
				<div className="flex items-center justify-between gap-2">
					<Button
						variant="text"
						size="sm"
						disabled={!apiKey && !draft}
						onClick={handleClear}
					>
						{t("assets.sounds.api_key.popover_clear")}
					</Button>
					<div className="flex items-center gap-2">
						<Button variant="text" size="sm" onClick={() => setOpen(false)}>
							{t("assets.sounds.api_key.popover_cancel")}
						</Button>
						<Button size="sm" onClick={handleSave}>
							{t("assets.sounds.api_key.popover_save")}
						</Button>
					</div>
				</div>
			</PopoverContent>
		</Popover>
	);
}

function SavedSoundsView() {
	const t = useT("editor.panels");
	const {
		savedSounds,
		isLoadingSavedSounds,
		savedSoundsError,
		loadSavedSounds,
		clearSavedSounds,
	} = useSoundsStore();

	const [playingId, setPlayingId] = useState<number | null>(null);
	const [audioElement, setAudioElement] = useState<HTMLAudioElement | null>(
		null,
	);

	const [showClearDialog, setShowClearDialog] = useState(false);

	useEffect(() => {
		loadSavedSounds();
	}, [loadSavedSounds]);

	const playSound = ({ sound }: { sound: SoundEffect }) => {
		if (playingId === sound.id) {
			audioElement?.pause();
			setPlayingId(null);
			return;
		}

		audioElement?.pause();

		if (sound.previewUrl) {
			const audio = new Audio(sound.previewUrl);
			audio.addEventListener("ended", () => {
				setPlayingId(null);
			});
			audio.addEventListener("error", () => {
				setPlayingId(null);
			});
			audio.play().catch((error) => {
				console.error("Failed to play sound preview:", error);
				setPlayingId(null);
			});

			setAudioElement(audio);
			setPlayingId(sound.id);
		}
	};

	const convertToSoundEffect = ({
		savedSound,
	}: {
		savedSound: SavedSound;
	}): SoundEffect => ({
		id: savedSound.id,
		name: savedSound.name,
		description: "",
		url: "",
		previewUrl: savedSound.previewUrl,
		downloadUrl: savedSound.downloadUrl,
		duration: savedSound.duration,
		filesize: 0,
		type: "audio",
		channels: 0,
		bitrate: 0,
		bitdepth: 0,
		samplerate: 0,
		username: savedSound.username,
		tags: savedSound.tags,
		license: savedSound.license,
		created: savedSound.savedAt,
		downloads: 0,
		rating: 0,
		ratingCount: 0,
	});

	if (isLoadingSavedSounds) {
		return (
			<div className="flex h-full items-center justify-center">
				<div className="text-muted-foreground text-sm">
					{t("assets.sounds.saved.loading")}
				</div>
			</div>
		);
	}

	if (savedSoundsError) {
		return (
			<div className="flex h-full items-center justify-center">
				<div className="text-destructive text-sm">
					{t("assets.sounds.saved.error_prefix", { message: savedSoundsError })}
				</div>
			</div>
		);
	}

	if (savedSounds.length === 0) {
		return (
			<div className="bg-background flex h-full flex-col items-center justify-center gap-3 p-4">
				<HugeiconsIcon
					icon={FavouriteIcon}
					className="text-muted-foreground size-10"
				/>
				<div className="flex flex-col gap-2 text-center">
					<p className="text-lg font-medium">
						{t("assets.sounds.saved.empty_title")}
					</p>
					<p className="text-muted-foreground text-sm text-balance">
						{t("assets.sounds.saved.empty_hint")}
					</p>
				</div>
			</div>
		);
	}

	return (
		<div className="mt-1 flex h-full flex-col gap-5">
			<div className="flex items-center justify-between">
				<p className="text-muted-foreground text-sm">
					{t("assets.sounds.saved.count", { count: savedSounds.length })}
				</p>
				<Dialog open={showClearDialog} onOpenChange={setShowClearDialog}>
					<DialogTrigger asChild>
						<Button
							variant="text"
							size="sm"
							className="text-muted-foreground hover:text-destructive h-auto !opacity-100"
						>
							{t("assets.sounds.saved.clear_all_button")}
						</Button>
					</DialogTrigger>
					<DialogContent>
						<DialogHeader>
							<DialogTitle>
								{t("assets.sounds.saved.clear_all_title")}
							</DialogTitle>
							<DialogDescription>
								{t("assets.sounds.saved.clear_all_description", {
									count: savedSounds.length,
								})}
							</DialogDescription>
						</DialogHeader>
						<DialogFooter>
							<Button variant="text" onClick={() => setShowClearDialog(false)}>
								{t("assets.sounds.saved.clear_all_cancel")}
							</Button>
							<Button
								variant="destructive"
								onClick={async (event) => {
									event.stopPropagation();
									await clearSavedSounds();
									setShowClearDialog(false);
								}}
							>
								{t("assets.sounds.saved.clear_all_confirm")}
							</Button>
						</DialogFooter>
					</DialogContent>
				</Dialog>
			</div>

			<div className="relative h-full overflow-hidden">
				<ScrollArea className="h-full flex-1">
					<div className="flex flex-col gap-4">
						{savedSounds.map((sound) => (
							<AudioItem
								key={sound.id}
								sound={convertToSoundEffect({ savedSound: sound })}
								isPlaying={playingId === sound.id}
								onPlay={playSound}
							/>
						))}
					</div>
				</ScrollArea>
			</div>
		</div>
	);
}

interface AudioItemProps {
	sound: SoundEffect;
	isPlaying: boolean;
	onPlay: ({ sound }: { sound: SoundEffect }) => void;
}

function AudioItem({ sound, isPlaying, onPlay }: AudioItemProps) {
	const t = useT("editor.panels");
	const { addSoundToTimeline, isSoundSaved, toggleSavedSound } =
		useSoundsStore();
	const isSaved = isSoundSaved({ soundId: sound.id });
	const downloadKey = freesoundDownloadKey({ soundId: sound.id });
	const isDownloading = useDownloadTracker((s) =>
		s.downloads.some((d) => d.id === downloadKey),
	);

	const handleClick = () => {
		onPlay({ sound });
	};

	const handleSaveClick = (event: React.MouseEvent<HTMLButtonElement>) => {
		event.stopPropagation();
		toggleSavedSound({ soundEffect: sound });
	};

	const handleAddToTimeline = async (
		event: React.MouseEvent<HTMLButtonElement>,
	) => {
		event.stopPropagation();
		if (isDownloading) return;
		await addSoundToTimeline({ sound });
	};

	return (
		<div className="group flex items-center gap-3 opacity-100 hover:opacity-75">
			<button
				type="button"
				className="flex min-w-0 flex-1 items-center gap-3 text-left"
				onClick={handleClick}
				aria-label={
					isPlaying
						? t("assets.sounds.item.pause_aria", { name: sound.name })
						: t("assets.sounds.item.play_aria", { name: sound.name })
				}
				title={
					isPlaying
						? t("assets.sounds.item.pause_tooltip")
						: t("assets.sounds.item.play_tooltip")
				}
			>
				<div className="bg-accent relative flex size-12 shrink-0 items-center justify-center overflow-hidden rounded-md">
					<div className="from-primary/20 absolute inset-0 bg-gradient-to-br to-transparent" />
					{isPlaying ? (
						<HugeiconsIcon icon={PauseIcon} className="size-5" />
					) : (
						<HugeiconsIcon icon={PlayIcon} className="size-5" />
					)}
				</div>

				<div className="min-w-0 flex-1 overflow-hidden">
					<p className="truncate text-sm font-medium">{sound.name}</p>
					<span className="text-muted-foreground block truncate text-xs">
						{sound.username}
					</span>
				</div>
			</button>

			<div className="flex items-center gap-3 pr-2">
				<Button
					variant="text"
					size="icon"
					className="text-muted-foreground hover:text-foreground w-auto !opacity-100 disabled:opacity-60"
					onClick={handleAddToTimeline}
					disabled={isDownloading}
					aria-label={
						isDownloading
							? t("assets.sounds.item.downloading_tooltip")
							: t("assets.sounds.item.add_tooltip")
					}
					title={
						isDownloading
							? t("assets.sounds.item.downloading_tooltip")
							: t("assets.sounds.item.add_tooltip")
					}
				>
					{isDownloading ? (
						<Spinner className="size-4" />
					) : (
						<HugeiconsIcon icon={PlusSignIcon} />
					)}
				</Button>
				<Button
					variant="text"
					size="icon"
					className={`hover:text-foreground w-auto !opacity-100 ${
						isSaved
							? "text-red-500 hover:text-red-600"
							: "text-muted-foreground"
					}`}
					onClick={handleSaveClick}
					aria-label={
						isSaved
							? t("assets.sounds.item.unsave_tooltip")
							: t("assets.sounds.item.save_tooltip")
					}
					title={
						isSaved
							? t("assets.sounds.item.unsave_tooltip")
							: t("assets.sounds.item.save_tooltip")
					}
				>
					<HugeiconsIcon
						icon={FavouriteIcon}
						className={`${isSaved ? "fill-current" : ""}`}
					/>
				</Button>
			</div>
		</div>
	);
}
