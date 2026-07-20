import { build } from "esbuild";

await build({
  entryPoints: ["src/index.ts"],
  bundle: true,
  format: "esm",
  platform: "node",
  target: "node24",
  outfile: "dist/index.js",
  external: ["node:*"],
  banner: { js: "#!/usr/bin/env node" },
});
