import { fileURLToPath, URL } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const agentProxy = Object.fromEntries(
  ["/suggest", "/remember", "/transfer", "/render", "/health", "/cut", "/library", "/box", "/gifs"].map((route) => [
    route,
    { target: "http://localhost:8787", changeOrigin: true },
  ]),
);
export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: {
      "@": fileURLToPath(new URL("./src", import.meta.url)),
    },
  },
  server: {
    proxy: agentProxy,
  },
  preview: {
    proxy: agentProxy,
  },
});
