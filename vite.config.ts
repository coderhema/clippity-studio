import { fileURLToPath, URL } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: {
      "@": fileURLToPath(new URL("./src", import.meta.url)),
    },
  },
  server: {
    proxy: {
      // Local dev: forward agent calls to the Node/Hono agent on :8787.
      "/suggest": {
        target: "http://localhost:8787",
        changeOrigin: true,
      },
      "/remember": {
        target: "http://localhost:8787",
        changeOrigin: true,
      },
      "/transfer": {
        target: "http://localhost:8787",
        changeOrigin: true,
      },
      "/render": {
        target: "http://localhost:8787",
        changeOrigin: true,
      },
      "/health": {
        target: "http://localhost:8787",
        changeOrigin: true,
      },
      "/cut": {
        target: "http://localhost:8787",
        changeOrigin: true,
      },
      "/library": {
        target: "http://localhost:8787",
        changeOrigin: true,
      },
      "/box": {
        target: "http://localhost:8787",
        changeOrigin: true,
      },
      "/gifs": {
        target: "http://localhost:8787",
        changeOrigin: true,
      },
    },
  },
});
