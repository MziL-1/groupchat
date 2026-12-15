/**
 * Bundle the browser frontend into `public/app.js`.
 *
 * Uses esbuild's JS API rather than a CLI string: the commandline needs
 * shell-escaped `--define:process.env.NODE_ENV=...` quoting, which is
 * exactlythe kind of thingthat breaks silently across platforms.
 */
import { build } from "esbuild";

await build({
  entryPoints: ["src/web/main.tsx"],
  bundle: true,
  outfile: "public/app.js",
  jsx: "automatic",
  format: "iife",
  target: "es2020",
  minify: true,
  // The UI is Chinese: esbuild's default `ascii` charset escapes every CJK
  // character as \uXXXX — 6 bytes instead of 3, and unreadable in devtools.
  charset: "utf8",
  // React reads this at runtime; leaving it undefined throws in the browser.
  define: { "process.env.NODE_ENV": '"production"' },
  logLevel: "info",
});
