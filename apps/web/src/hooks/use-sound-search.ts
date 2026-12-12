import { useEffect } from "react";
import { useSoundsStore } from "@/stores/sounds-store";
import { useFreesoundSettingsStore } from "@/stores/freesound-settings-store";
import {
	FreesoundApiKeyMissingError,
	searchFreesoundEffects,
} from "@/lib/sounds/freesound";

const SEARCH_DEBOUNCE_MS = 300;

function toErrorMessage(err: unknown, fallback: string): string {
	if (err instanceof Error) return err.message;
	return fallback;
}

export function useSoundSearch({
	query,
	commercialOnly,
}: {
	query: string;
	commercialOnly: boolean;
}) {
	const apiKey = useFreesoundSettingsStore((s) => s.apiKey);
	const {
		searchResults,
		isSearching,
		searchError,
		lastSearchQuery,
		currentPage,
		hasNextPage,
		isLoadingMore,
		totalCount,
		setSearchResults,
		setSearching,
		setSearchError,
		setLastSearchQuery,
		setCurrentPage,
		setHasNextPage,
		setTotalCount,
		setLoadingMore,
		appendSearchResults,
		appendTopSounds,
		resetPagination,
	} = useSoundsStore();

	const loadMore = async () => {
		if (isLoadingMore || !hasNextPage) return;

		try {
			setLoadingMore({ loading: true });
			const nextPage = currentPage + 1;
			const data = await searchFreesoundEffects({
				apiKey,
				query: query.trim() || undefined,
				page: nextPage,
				commercialOnly,
			});

			if (query.trim()) {
				appendSearchResults({ results: data.results });
			} else {
				appendTopSounds({ results: data.results });
			}

			setCurrentPage({ page: nextPage });
			setHasNextPage({ hasNext: !!data.next });
			setTotalCount({ count: data.count });
		} catch (err) {
			setSearchError({ error: toErrorMessage(err, "Load more failed") });
		} finally {
			setLoadingMore({ loading: false });
		}
	};

	useEffect(() => {
		if (!query.trim()) {
			setSearchResults({ results: [] });
			setSearchError({ error: null });
			setLastSearchQuery({ query: "" });
			return;
		}

		// Same query, results already in memory — skip refetch. Note we no
		// longer skip the request just because there is no API key: without
		// a key `searchFreesoundEffects` throws `FreesoundApiKeyMissingError`
		// synchronously below, and we surface that message to the UI so the
		// user knows to open the settings popover.
		if (query === lastSearchQuery && searchResults.length > 0) {
			return;
		}

		let ignore = false;
		const controller = new AbortController();

		const timeoutId = setTimeout(async () => {
			try {
				setSearching({ searching: true });
				setSearchError({ error: null });
				resetPagination();

				const data = await searchFreesoundEffects({
					apiKey,
					query,
					page: 1,
					commercialOnly,
					signal: controller.signal,
				});

				if (ignore) return;

				setSearchResults({ results: data.results });
				setLastSearchQuery({ query });
				setHasNextPage({ hasNext: !!data.next });
				setTotalCount({ count: data.count });
				setCurrentPage({ page: 1 });
			} catch (err) {
				if (ignore || (err as Error).name === "AbortError") return;
				if (err instanceof FreesoundApiKeyMissingError) {
					setSearchResults({ results: [] });
				}
				setSearchError({ error: toErrorMessage(err, "Search failed") });
			} finally {
				if (!ignore) setSearching({ searching: false });
			}
		}, SEARCH_DEBOUNCE_MS);

		return () => {
			clearTimeout(timeoutId);
			controller.abort();
			ignore = true;
		};
	}, [
		query,
		apiKey,
		commercialOnly,
		lastSearchQuery,
		searchResults.length,
		setSearchResults,
		setSearching,
		setSearchError,
		setLastSearchQuery,
		setCurrentPage,
		setHasNextPage,
		setTotalCount,
		resetPagination,
	]);

	return {
		results: searchResults,
		isLoading: isSearching,
		error: searchError,
		loadMore,
		hasNextPage,
		isLoadingMore,
		totalCount,
	};
}
