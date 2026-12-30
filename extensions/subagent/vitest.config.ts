import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

// Pi's runtime packages are not installed here. Resolve them from the live Pi release.
// "current" is a symlink to the active release, so upgrades do not break this config.
const release = (file: string) =>
  fileURLToPath(new URL(`../../install/releases/current/node_modules/${file}`, import.meta.url));

export default defineConfig({
  test: { pool: "forks" },
  resolve: {
    alias: {
      "@earendil-works/pi-coding-agent": release("@earendil-works/pi-coding-agent/dist/index.js"),
      "@earendil-works/pi-ai": release("@earendil-works/pi-ai/dist/index.js"),
      "@earendil-works/pi-tui": release("@earendil-works/pi-tui/dist/index.js"),
      typebox: release("typebox"),
    },
  },
});
