import { build } from "esbuild";

await build({
  entryPoints: ["src/index.ts"],
  bundle: true,
  format: "esm",
  platform: "browser",
  target: "esnext",
  minify: true,
  outfile: "dist/worker.js",
  external: ["cloudflare:workers", "cloudflare:test", "node:*"],
});
