import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./fonts.css";
import "./prototype.css";
import "./app.css";
import "./theme.css";
import { App } from "./App";
import { DialogProvider, ToastProvider } from "./ui";

// Theme before first paint: saved choice, else the computer's setting.
try {
  const saved = localStorage.getItem("onepms.theme");
  const dark = saved ? saved === "dark" : window.matchMedia("(prefers-color-scheme: dark)").matches;
  document.documentElement.classList.toggle("dark", dark);
} catch { /* private mode */ }

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <ToastProvider>
      <DialogProvider>
        <App />
      </DialogProvider>
    </ToastProvider>
  </StrictMode>,
);

// Installable app: the service worker keeps OnePMS's own files for fast start (never hotel data).
if ("serviceWorker" in navigator && import.meta.env.PROD) {
  window.addEventListener("load", () => { navigator.serviceWorker.register("/sw.js").catch(() => { /* not critical */ }); });
}
