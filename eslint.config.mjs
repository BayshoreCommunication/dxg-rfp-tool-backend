import js from "@eslint/js";
import tseslint from "typescript-eslint";

// Every source file is linted: there is no list of files to keep up to date.
// A new controller, route, script or test is checked the moment it exists.

const nodeGlobals = Object.fromEntries(
  [
    "require", "module", "exports", "__dirname", "__filename", "process", "console", "global",
    "setTimeout", "clearTimeout", "setInterval", "clearInterval", "setImmediate", "clearImmediate",
    "queueMicrotask", "structuredClone", "performance", "crypto", "Buffer", "URL", "URLSearchParams",
    "fetch", "Request", "Response", "Headers", "FormData", "Blob", "AbortController", "AbortSignal",
    "TextEncoder", "TextDecoder",
  ].map((name) => [name, "readonly"]),
);

export default tseslint.config(
  {
    ignores: ["dist/**", "node_modules/**", "contracts/generated/**", "site/**", "uploads/**", "deploy/aws/cdk.out/**"],
  },
  {
    files: ["**/*.ts"],
    extends: [js.configs.recommended, ...tseslint.configs.recommended],
    rules: {
      "@typescript-eslint/consistent-type-imports": "error",
      "@typescript-eslint/no-explicit-any": "error",
      "@typescript-eslint/no-unused-vars": [
        "error",
        { argsIgnorePattern: "^_", ignoreRestSiblings: true },
      ],
    },
  },
  {
    // Integration tests read untyped JSON answers from the running API (`res.body.data.rows.map(...)`).
    // Typing every response would restate the API in the tests, so `any` is allowed here and only here.
    files: ["tests-integration/**/*.ts"],
    rules: {
      "@typescript-eslint/no-explicit-any": "off",
    },
  },
  {
    files: ["**/*.js", "**/*.cjs"],
    extends: [js.configs.recommended],
    languageOptions: { sourceType: "commonjs", globals: nodeGlobals },
    rules: {
      "no-unused-vars": ["error", { argsIgnorePattern: "^_", ignoreRestSiblings: true }],
    },
  },
  {
    files: ["**/*.mjs"],
    extends: [js.configs.recommended],
    languageOptions: { sourceType: "module", globals: nodeGlobals },
  },
  {
    files: ["src/**/domain/**/*.ts", "src/**/application/**/*.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: ["**/infrastructure/**", "**/http/**", "**/workers/**"],
              message:
                "Domain/application code must depend on ports, not outer-layer adapters.",
            },
          ],
        },
      ],
    },
  },
);
