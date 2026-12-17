import { defineConfig } from "vitest/config";
import { fileURLToPath } from "node:url";

// Resolve workspace packages to source so unit & integration tests run without a prior build step.
export default defineConfig({
  resolve: {
    alias: {
      "@figspec/core": fileURLToPath(new URL("./packages/core/src/index.ts", import.meta.url)),
      "@figspec/storage": fileURLToPath(new URL("./packages/storage/src/index.ts", import.meta.url)),
      "@figspec/bridge": fileURLToPath(new URL("./packages/bridge/src/index.ts", import.meta.url)),
      "@figspec/mcp": fileURLToPath(new URL("./packages/mcp/src/index.ts", import.meta.url)),
    },
  },
});
