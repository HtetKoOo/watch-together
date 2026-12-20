import { defineConfig } from "vite";

// Vite builds the page into dist/; Wrangler serves dist/ as static assets
// and runs the Worker for /ws/* (see wrangler.jsonc).
export default defineConfig({
  build: { outDir: "dist", emptyOutDir: true },
});
