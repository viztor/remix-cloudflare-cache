import { defineConfig } from "vite-plus";

import manifest from "./package.json" with { type: "json" };

// A standalone checkout has no workspace .gitignore.
const generated = ["**/node_modules/**", "**/dist/**", "**/coverage/**"];

export default defineConfig({
  pack: {
    // Build every public entry together so they share one request context.
    entry: Object.values(manifest.exports),
    format: "esm",
    fixedExtension: false,
    target: "es2023",
    dts: true,
    clean: true,
  },
  test: {
    include: ["test/**/*.test.ts"],
  },
  lint: {
    options: { typeAware: true, typeCheck: true },
    categories: { correctness: "error" },
    rules: {
      "typescript/no-floating-promises": "error",
      "typescript/no-misused-promises": "error",
      "typescript/await-thenable": "error",
      "typescript/only-throw-error": "error",
      "typescript/no-for-in-array": "error",
      "typescript/no-implied-eval": "error",
      "typescript/prefer-promise-reject-errors": "error",
      eqeqeq: ["error", "always", { null: "ignore" }],
    },
    ignorePatterns: generated,
  },
  fmt: {
    printWidth: 80,
    proseWrap: "never",
    trailingComma: "es5",
    sortImports: { ignoreCase: true, newlinesBetween: true, order: "asc" },
    sortPackageJson: true,
    ignorePatterns: [...generated, "pnpm-lock.yaml"],
  },
});
