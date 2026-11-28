import { defineConfig } from "vitest/config";

// Only pure logic (no DOM, no Tauri) is tested here, so no React or Tauri
// plugins: the app's own vite.config.ts is not needed for these tests.
export default defineConfig({
  test: { include: ["test/**/*.test.ts"], environment: "node" },
});
