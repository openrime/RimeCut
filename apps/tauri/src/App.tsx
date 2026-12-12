import { Routes, Route, Navigate } from "react-router";
import { ThemeProvider } from "next-themes";
import { TooltipProvider } from "@/components/ui/tooltip";
import { Toaster } from "@/components/ui/sonner";
import { Component, type ErrorInfo, type ReactNode, Suspense, lazy } from "react";
import ProjectsPage from "./routes/projects";
import { I18nBootstrap } from "@/lib/i18n/bootstrap-client";
import { useT } from "@/lib/i18n";
import { EditorRouteLoading } from "./editor-route-loading";

const EditorPage = lazy(() => import("./routes/editor"));

interface ErrorBoundaryState {
  hasError: boolean;
  error: Error | null;
}

class ErrorBoundary extends Component<{ children: ReactNode }, ErrorBoundaryState> {
  state: ErrorBoundaryState = { hasError: false, error: null };

  static getDerivedStateFromError(error: Error) {
    return { hasError: true, error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error("[ErrorBoundary]", error, info.componentStack);
  }

  reset = () => this.setState({ hasError: false, error: null });

  render() {
    if (this.state.hasError) {
      return <ErrorBoundaryFallback error={this.state.error} onReset={this.reset} />;
    }
    return this.props.children;
  }
}

function ErrorBoundaryFallback({
  error,
  onReset,
}: {
  error: Error | null;
  onReset: () => void;
}) {
  // Inside the provider tree, so we can localize. If i18n itself is what
  // blew up, the fallback returns the raw key — still readable.
  const t = useT("common");
  return (
    <div className="flex h-screen items-center justify-center bg-black text-white p-8">
      <div className="max-w-2xl space-y-4">
        <h1 className="text-xl font-bold text-red-400">
          {t("errors.runtime_error_title")}
        </h1>
        <pre className="text-sm whitespace-pre-wrap text-gray-300 bg-gray-900 p-4 rounded overflow-auto max-h-96">
          {error?.message || String(error)}
          {"\n\n"}
          {error?.stack || t("errors.no_stack")}
        </pre>
        <button className="px-4 py-2 bg-white text-black rounded" onClick={onReset}>
          {t("actions.retry")}
        </button>
      </div>
    </div>
  );
}

export default function App() {
  return (
    <I18nBootstrap>
      <ThemeProvider attribute="class" defaultTheme="dark" disableTransitionOnChange>
        <TooltipProvider>
          <Toaster />
          <ErrorBoundary>
            <Routes>
              <Route path="/" element={<Navigate to="/projects" replace />} />
              <Route path="/projects" element={<ProjectsPage />} />
              <Route
                path="/editor/:project_id"
                element={
                  <Suspense fallback={<EditorRouteLoading />}>
                    <EditorPage />
                  </Suspense>
                }
              />
            </Routes>
          </ErrorBoundary>
        </TooltipProvider>
      </ThemeProvider>
    </I18nBootstrap>
  );
}
