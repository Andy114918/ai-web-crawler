/** `crawler.mjs setup`: connects the AI apps on this computer to the crawler. */

import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export interface SetupOptions {
	/** The crawler file the apps should run. */
	file: string;
	home: string;
	/** Where VS Code keeps its user settings. */
	vscode: string;
	dryRun?: boolean;
	log: (line: string) => void;
	/** Runs Claude Code's own command. Throws when it isn't installed. */
	claude: (args: string[]) => string;
}

export function vscodeDir(home: string): string {
	if (process.platform === "win32") return join(process.env.APPDATA ?? join(home, "AppData/Roaming"), "Code/User");
	if (process.platform === "darwin") return join(home, "Library/Application Support/Code/User");
	return join(process.env.XDG_CONFIG_HOME ?? join(home, ".config"), "Code/User");
}

export const runClaude = (args: string[]) => execFileSync("claude", args, { encoding: "utf8", timeout: 60_000, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });

/** Adds one server and leaves everything else in the file as it was. */
function addServer(config: string, key: string, entry: object, dryRun: boolean): string {
	let settings: Record<string, any> = {};
	const exists = existsSync(config);
	if (exists) {
		const text = readFileSync(config, "utf8").replace(/^\uFEFF/, "");
		try {
			settings = text.trim() ? JSON.parse(text) : {};
		} catch {
			// Probably comments or a typo. Rewriting it would lose them, so leave it alone.
			throw new Error(`could not read ${config} as plain JSON, so nothing was changed. Add the server by hand.`);
		}
	}
	if (JSON.stringify(settings[key]?.["web-crawler"]) === JSON.stringify(entry)) return "already connected";
	if (dryRun) return `would add web-crawler to ${config}`;
	settings[key] = { ...settings[key], "web-crawler": entry };
	if (exists) copyFileSync(config, `${config}.before-web-crawler.bak`);
	else mkdirSync(dirname(config), { recursive: true });
	writeFileSync(config, `${JSON.stringify(settings, null, 2)}\n`);
	return exists ? "connected (a backup of the old settings is next to the file)" : "connected";
}

export function setup(o: SetupOptions): void {
	const step = (app: string, run: () => string) => {
		try {
			o.log(`${app}: ${run()}`);
		} catch (err) {
			o.log(`${app}: ${err instanceof Error ? err.message.split("\n")[0] : err}`);
		}
	};
	const dryRun = !!o.dryRun;
	let hasClaudeCode = true;
	try {
		o.claude(["--version"]);
	} catch {
		hasClaudeCode = false;
	}
	if (hasClaudeCode)
		step("Claude Code", () => {
			let current = "";
			try {
				current = o.claude(["mcp", "get", "web-crawler"]);
			} catch {}
			if (current.includes(o.file)) return "already connected";
			if (current) return "has a web-crawler that points somewhere else. To replace it, run: claude mcp remove web-crawler -s user, then this setup again";
			if (dryRun) return "would add web-crawler";
			o.claude(["mcp", "add", "--scope", "user", "web-crawler", "--", "node", o.file]);
			return "connected";
		});
	if (existsSync(join(o.home, ".cursor"))) step("Cursor", () => addServer(join(o.home, ".cursor/mcp.json"), "mcpServers", { command: "node", args: [o.file] }, dryRun));
	if (existsSync(o.vscode)) step("VS Code", () => addServer(join(o.vscode, "mcp.json"), "servers", { type: "stdio", command: "node", args: [o.file] }, dryRun));
	o.log(`
Claude Desktop needs one step from you, because it rewrites its own settings while it runs:
  1. Copy the lines below.
  2. Settings > Desktop app > Extensions: Manage > Local MCP servers: Edit config
     (older versions: Settings > Developer > Edit Config)
  3. Quit Claude completely, open the file, and paste them right after "mcpServers": {
     (leave out the last comma if it is the only server there)
  4. Save, and open Claude again.

    "web-crawler": {
      "command": "node",
      "args": [${JSON.stringify(o.file)}]
    },

${dryRun ? "Nothing was changed. Run it again without --dry-run to connect the apps." : "Restart each app, then say: Use web-crawler to read example.com"}`);
}
