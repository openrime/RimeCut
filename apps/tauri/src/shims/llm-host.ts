import { fetch } from "@tauri-apps/plugin-http";
import { createNativeLLMBackend } from "./native-llm-backend";

// Both Vite development and packaged Tauri use Rust HTTP, without a server
// or WebView CORS requirements. Provider URLs come from the user's settings.
export const hostLLMBackend = createNativeLLMBackend(fetch);
