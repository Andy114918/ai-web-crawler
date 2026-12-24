// Packs dist/crawler.mjs into ai-web-crawler.mcpb and records its version and SHA-256 in server.json.
import { execSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";

const { version } = JSON.parse(readFileSync("package.json", "utf8"));
const manifest = JSON.parse(readFileSync("mcpb/manifest.json", "utf8"));
const server = JSON.parse(readFileSync("server.json", "utf8"));
const save = (file, data) => writeFileSync(file, JSON.stringify(data, null, 2) + "\n");

rmSync("build", { recursive: true, force: true });
mkdirSync("build/bundle/dist", { recursive: true });
save("mcpb/manifest.json", { ...manifest, version });
cpSync("mcpb/manifest.json", "build/bundle/manifest.json");
cpSync("dist/crawler.mjs", "build/bundle/dist/crawler.mjs");
for (const f of ["README.md", "LICENSE"]) cpSync(f, `build/bundle/${f}`);
execSync("npx -y @anthropic-ai/mcpb@2.1.2 pack build/bundle build/ai-web-crawler.mcpb", { stdio: "inherit" });

const fileSha256 = createHash("sha256").update(readFileSync("build/ai-web-crawler.mcpb")).digest("hex");
server.version = version;
Object.assign(server.packages[0], {
	identifier: `https://github.com/Andy114918/ai-web-crawler/releases/download/v${version}/ai-web-crawler.mcpb`,
	version,
	fileSha256,
});
save("server.json", server);
console.log(`Upload build/ai-web-crawler.mcpb to release v${version}. SHA-256: ${fileSha256}`);
