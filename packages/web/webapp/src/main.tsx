import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { registerSW } from "virtual:pwa-register";
import { App } from "./App";
import { RenderErrorBoundary, RootErrorFallback } from "./components/RenderErrorBoundary";
import { ConsoleStoreProvider } from "./console-store";
import { observeTransferredResources } from "./data-usage";
import { NotificationsProvider } from "./notifications";
import { InboxProvider } from "./inbox";
import { initSidePanelEmbed } from "./extension-bridge";
import { WebRuntimeProvider } from "./runtime";
import { registerServiceWorkerUpdates } from "./service-worker-update";
import { installVisualViewport } from "./visual-viewport";
import "./styles.css";

// Before anything writes history: the Chrome side panel frames the console
// with `?embed=sidepanel`; the app's own route writes drop that query.
initSidePanelEmbed(window);

const disposeVisualViewport = installVisualViewport();
if (import.meta.hot) import.meta.hot.dispose(disposeVisualViewport);

// `prompt` mode: a new build is downloaded and staged, and `App` decides when
// it takes over -- never in the middle of a turn the operator is watching.
registerServiceWorkerUpdates(registerSW);

// Everything the browser fetches on the page's own behalf -- images above all --
// counted against the session meter the sidebar shows. Installed here rather
// than on import so nothing but the real app ever gets an observer.
observeTransferredResources();

createRoot(document.getElementById("root")!).render(
  <RenderErrorBoundary
    scope="console"
    fallback={() => <RootErrorFallback />}
  >
    <StrictMode>
      <ConsoleStoreProvider>
        <NotificationsProvider>
          <InboxProvider>
            <WebRuntimeProvider>
              <App />
            </WebRuntimeProvider>
          </InboxProvider>
        </NotificationsProvider>
      </ConsoleStoreProvider>
    </StrictMode>
  </RenderErrorBoundary>,
);
