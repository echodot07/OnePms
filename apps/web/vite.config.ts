import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  // Three pages: the OnePMS app, the public hotel page / booking engine (/h/<slug>), and the OnePMS website (landing + legal).
  build: { rollupOptions: { input: { main: "index.html", book: "book.html", site: "site.html" } } },
  server: {
    port: 5173,
    // Allow VS Code port-forwarding / tunnel hostnames.
    allowedHosts: true,
    proxy: { "/api": "http://127.0.0.1:3001" },
  },
});
