import react from "@vitejs/plugin-react";
import { defineConfig } from "electron-vite";
import type { Plugin } from "vite";

/** Strict CSP for the production renderer. The dev server needs inline scripts and websockets for HMR. */
const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "font-src 'self' data:",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
].join("; ");

function csp(): Plugin {
  return {
    name: "sqa-csp",
    apply: "build",
    transformIndexHtml: (html) =>
      html.replace("<head>", `<head>\n    <meta http-equiv="Content-Security-Policy" content="${CSP}" />`),
  };
}

export default defineConfig({
  // Workspace packages ship TypeScript sources, so main bundles them (and their dependencies); only Electron and
  // Node built-ins (including node:sqlite) stay external.
  main: {
    build: {
      externalizeDeps: false,
      rollupOptions: { external: ["electron", /^node:/] },
    },
  },
  // Sandboxed preloads must be a single CommonJS file that requires nothing but electron.
  preload: {
    build: {
      externalizeDeps: false,
      rollupOptions: {
        external: ["electron"],
        output: { format: "cjs", entryFileNames: "[name].cjs" },
      },
    },
  },
  renderer: {
    plugins: [react(), csp()],
  },
});
