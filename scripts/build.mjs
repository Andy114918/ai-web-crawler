import { build } from "esbuild";
await build({
	entryPoints: ["src/cli.ts"], outfile: "dist/crawler.mjs", bundle: true, platform: "node", format: "esm", target: "node22", minify: true, legalComments: "eof",
	banner: { js: 'import{createRequire as __cr}from"node:module";const require=__cr(import.meta.url);' },
});
