import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

export default defineConfig({
  css: { postcss: { plugins: [] } },
  plugins: [react()],
  resolve: {
    alias: [
      {
        find: /^react-native-svg(\/.*)?$/,
        replacement: fileURLToPath(new URL("./src/__tests__/react-native-svg.stub.ts", import.meta.url)),
      },
      { find: /^react-native$/, replacement: "react-native-web" },
      {
        find: "@react-native/assets-registry/registry",
        replacement: "react-native-web/dist/modules/AssetRegistry",
      },
      {
        find: /^(inline-style-prefixer|css-in-js-utils)\/lib\/(.*)$/,
        replacement: "$1/es/$2",
      },
    ],
    extensions: [
      ".web.js",
      ".web.jsx",
      ".web.ts",
      ".web.tsx",
      ".mjs",
      ".js",
      ".mts",
      ".ts",
      ".jsx",
      ".tsx",
      ".json",
    ],
    dedupe: ["react", "react-dom", "react-native-web", "@hanzo/gui"],
  },
  test: {
    environment: "jsdom",
    testTimeout: 120_000,
    hookTimeout: 120_000,
    include: ["src/**/*.test.ts", "src/**/*.test.tsx"],
    server: {
      deps: {
        inline: [/@hanzo\/booker/, /@hanzo\/gui/, /@hanzo\/ui/, /@hanzogui\//, /react-native/],
      },
    },
  },
});
