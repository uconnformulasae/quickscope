import { createRoot } from "react-dom/client";
import App from "./App";
import { PreferencesProvider } from "./lib/usePreferences";
import { getInitialTheme } from "./lib/useTheme";
import "./fonts.css";
// The live dashboard's grid CSS loads here, not with the lazy live view, so it
// stays ahead of index.css, whose grid overrides win their ties by coming later.
import "react-grid-layout/css/styles.css";
import "react-resizable/css/styles.css";
import "./index.css";

// Apply saved theme immediately to prevent flash
document.documentElement.classList.add(getInitialTheme());

const root = document.getElementById("root");
if (!root) throw new Error("Root element not found");
createRoot(root).render(
  <PreferencesProvider>
    <App />
  </PreferencesProvider>,
);
