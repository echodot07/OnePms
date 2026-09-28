import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  // Two pages: the OnePMS app, and the public hotel page / booking engine (/h/<slug>).
  build: { rollupOptions: { input: { main: "index.html", book: "book.html" } } },
  server: {
    port: 5173,
    // Allow VS Code port-forwarding / tunnel hostnames.
    allowedHosts: true,
    proxy: { "/api": "http://127.0.0.1:3001" },
  },
});
