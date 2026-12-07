import { FlatCompat } from "@eslint/eslintrc";
import prettierPlugin from "eslint-plugin-prettier";
import { defineConfig } from "eslint/config";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const compat = new FlatCompat({
  baseDirectory: __dirname,
});

export default defineConfig([
  {
    ignores: ["next-env.d.ts"],
  },
  {
    plugins: {
      prettier: prettierPlugin,
    },
    extends: compat.extends("next/core-web-vitals", "next/typescript", "prettier"),

    rules: {
      "@typescript-eslint/no-explicit-any": "off",
      "@typescript-eslint/ban-ts-comment": "off",

      "prettier/prettier": [
        "warn",
        {
          endOfLine: "auto",
        },
      ],
    },
  },
  {
    // No session replay: recording visitors' keystrokes and DOM can count as wiretapping (CIPA) and
    // needs prior consent under GDPR. Only Mixpanel's core build (no recorder) may be loaded, and no
    // record_* option (record_sessions_percent, record_heatmap_data, ...) may be set.
    rules: {
      "no-restricted-syntax": [
        "error",
        ...["ImportDeclaration", "ImportExpression"].map(node => ({
          selector: `${node}[source.value=/^mixpanel-browser/]:not([source.value=/mixpanel-core\\.cjs$/])`,
          message: "Import mixpanel-browser/dist/mixpanel-core.cjs only: other builds bundle session recording.",
        })),
        {
          selector: "Property[key.name=/^record_/], Property[key.value=/^record_/]",
          message: "Mixpanel session recording and heatmaps stay off. See utils/analytics/index.ts.",
        },
      ],
    },
  },
]);
