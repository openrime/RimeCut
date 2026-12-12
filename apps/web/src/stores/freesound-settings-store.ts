import { create } from "zustand";
import { persist } from "zustand/middleware";

interface FreesoundSettingsState {
	apiKey: string;
	setApiKey: (apiKey: string) => void;
	clearApiKey: () => void;
}

/**
 * BYOK for the Sounds panel — the user supplies their own Freesound API
 * token, and the client calls the Freesound API directly (Freesound sends
 * `Access-Control-Allow-Origin: *`, so no server proxy is needed). This
 * mirrors the AI Agent BYOK pattern in `ai-settings-store.ts`:
 * per-device persistence, nothing leaves the machine except the request
 * to Freesound itself.
 */
export const useFreesoundSettingsStore = create<FreesoundSettingsState>()(
	persist(
		(set) => ({
			apiKey: "",
			setApiKey: (apiKey) => set({ apiKey }),
			clearApiKey: () => set({ apiKey: "" }),
		}),
		{
			name: "freesound-settings",
			partialize: (state) => ({ apiKey: state.apiKey }),
		},
	),
);
