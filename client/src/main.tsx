import { createRoot } from "react-dom/client";
import App from "./App";
import { PreferencesProvider } from "./lib/usePreferences";
import { getInitialTheme } from "./lib/useTheme";
import "./fonts.css";
import "@fontsource/jetbrains-mono/400.css";
import "@fontsource/jetbrains-mono/500.css";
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
