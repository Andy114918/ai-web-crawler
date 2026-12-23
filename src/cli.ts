#!/usr/bin/env node
/** Runs on your computer: an MCP server over stdio, or a command-line tool. */

import { mkdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { Crawler, VERSION } from "./crawler";
import { nodePlatform, openDb } from "./node";
import { Store } from "./store";
import { createServer, formatPage } from "./tools";

const HELP = `ai-web-crawler ${VERSION}

  ai-web-crawler                       start the MCP server (this is what your AI app runs)
  ai-web-crawler scrape <url>          print a page as Markdown
  ai-web-crawler map <url> [words]     list a site's pages
  ai-web-crawler crawl <url>           read many pages

Options
  --pages <n>    crawl: how many pages to read (default 10)
  --out <dir>    crawl: save each page as a Markdown file in this folder
  --fresh        ignore saved copies

Pages are saved in ${join(homedir(), ".ai-web-crawler")} (change it with CRAWLER_DATA).`;

async function main() {
	const { values, positionals } = parseArgs({
		allowPositionals: true,
		options: { pages: { type: "string" }, out: { type: "string" }, fresh: { type: "boolean" }, help: { type: "boolean", short: "h" }, version: { type: "boolean", short: "v" } },
	});
	if (values.version) return console.log(VERSION);
	if (values.help) return console.log(HELP);
	const dir = process.env.CRAWLER_DATA || join(homedir(), ".ai-web-crawler");
	await mkdir(dir, { recursive: true });
	const crawler = new Crawler(new Store(openDb(join(dir, "pages.db"))), nodePlatform());
	const [command, target, ...rest] = positionals;
	const maxAgeHours = values.fresh ? 0 : 24;

	if (!command) return void serveStdio(() => createServer(crawler), { onerror: (e) => console.error(e.message) });
	if (!target || !["scrape", "map", "crawl"].includes(command)) {
		console.error(HELP);
		process.exitCode = 1;
		return;
	}
	if (command === "scrape") return console.log(formatPage(await crawler.scrape(target, { maxAgeHours }), Infinity));
	if (command === "map") {
		const r = await crawler.map(target, { search: rest.join(" ") || undefined, limit: 1000 });
		console.log(r.urls.join("\n"));
		return console.error(`${r.total} pages found`);
	}
	const maxPages = Number(values.pages ?? 10);
	if (!Number.isInteger(maxPages) || maxPages < 1) throw new Error("--pages needs a whole number of 1 or more.");
	if (values.out) await mkdir(values.out, { recursive: true });
	const used = new Set<string>();
	let r = await crawler.startCrawl(target, { maxPages, maxAgeHours });
	for (;;) {
		for (const { page, source } of r.pages) {
			console.log(`${page.url}  ${page.markdown.length} characters, ${source}`);
			if (!values.out) continue;
			const { hostname, pathname, search } = new URL(page.url);
			const base = `${hostname}${pathname}${search}`.replace(/[^a-z0-9.]+/gi, "-").replace(/^[-.]+|[-.]+$/g, "").slice(0, 120);
			let name = base;
			for (let i = 2; used.has(name.toLowerCase()); i++) name = `${base}-${i}`;
			used.add(name.toLowerCase());
			await writeFile(join(values.out, `${name}.md`), `# ${page.title}\n\nSource: ${page.url}\n\n${page.markdown}\n`);
		}
		for (const f of r.failed) console.error(`Could not read ${f.url}: ${f.error}`);
		if (r.finished) break;
		r = await crawler.continueCrawl(r.id);
	}
	console.error(`${r.done} pages read${r.waiting ? `, ${r.waiting} more known` : ""}`);
}

main().catch((err) => {
	console.error(err instanceof Error ? err.message : err);
	process.exitCode = 1;
});
