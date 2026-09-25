import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./prototype.css";
import "./app.css";
import { App } from "./App";
import { ToastProvider } from "./ui";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <ToastProvider>
      <App />
    </ToastProvider>
  </StrictMode>,
);
