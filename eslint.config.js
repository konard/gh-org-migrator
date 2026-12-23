import js from "@eslint/js";
import globals from "globals";

export default [
  { ignores: ["data/**", "backup-of-data*/**", "ci-logs/**"] },
  js.configs.recommended,
  {
    languageOptions: { globals: globals.node },
    rules: {
      "max-lines": ["error", 1000],
      "no-unused-vars": [
        "error",
        { argsIgnorePattern: "^_", caughtErrors: "none" },
      ],
      "no-constant-binary-expression": "error",
      "no-duplicate-imports": "error",
    },
  },
];
