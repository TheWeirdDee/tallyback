import { defineConfig } from "tsup";

// Workspace packages are TypeScript sources, so they are bundled into the output. Third-party packages stay
// external and are installed in the runtime image.
export default defineConfig({
  entry: ["src/index.ts", "src/keeper-main.ts"],
  format: ["esm"],
  target: "node22",
  outDir: "dist",
  splitting: false,
  clean: true,
  noExternal: ["@tallyback/shared", "@tallyback/database"],
});
