import tseslint from "typescript-eslint";

const development = [
  "**/tools/**",
  "**/catalog/curated/**",
  "**/catalog/sources/**",
  "**/luadraw-src*/**",
  "**/luadraw-v*-src/**",
  "**/luadraw-LSP-Ref*/**",
];
const restrict = (group) => ["error", { patterns: [{ group }] }];

export default tseslint.config(
  {
    ignores: [
      "dist/**",
      "node_modules/**",
      "luadraw-src-v*/**",
      "luadraw-v*-src/**",
      "luadraw-LSP-Ref*/**",
    ],
  },
  ...tseslint.configs.recommended,
  {
    files: ["**/*.ts"],
    rules: {
      "@typescript-eslint/no-explicit-any": "error",
      "@typescript-eslint/ban-ts-comment": [
        "error",
        { "ts-ignore": true, "ts-nocheck": true, "ts-expect-error": true },
      ],
      "no-restricted-syntax": [
        "error",
        {
          selector: "TSAsExpression > TSAsExpression.expression",
          message: "Narrow unknown values instead of using double assertions.",
        },
      ],
    },
  },
  {
    files: ["src/**/*.ts"],
    rules: { "no-restricted-imports": restrict(development) },
  },
  {
    files: ["src/engine/**/*.ts", "catalog/schema.ts"],
    rules: {
      "no-restricted-imports": restrict([
        ...development,
        "vscode",
        "vscode-*",
        "@vscode/*",
        "node:*",
        "**/vscode/**",
      ]),
    },
  },
  {
    files: ["src/vscode/**/*.ts"],
    rules: {
      "no-restricted-imports": restrict([
        ...development,
        "**/engine/**",
        "!**/engine/engine",
        "!**/engine/model",
      ]),
    },
  },
);
