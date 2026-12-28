/** The real server, driven by a real MCP client. */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { describe, expect, it } from "vitest";
import { findBrowser, nodePlatform } from "../src/node";

const TOOLS = ["batch_scrape", "check_changes", "crawl", "export_saved", "extract_tables", "find_data", "get_data", "map", "scrape", "screenshot", "search_saved"];
const text = (r: any) => r.content[0].text as string;

async function exercise(client: Client) {
	expect((await client.listTools()).tools.map((t) => t.name).sort()).toEqual(TOOLS);
	const refused = await client.callTool({ name: "scrape", arguments: { url: "http://127.0.0.1/" } });
	expect(refused.isError).toBe(true);
	expect(text(refused)).toMatch(/private/);
	// Creates the database and its search index.
	expect(text(await client.callTool({ name: "search_saved", arguments: { query: "hello world" } }))).toMatch(/Nothing in the saved pages/);
	expect(text(await client.callTool({ name: "crawl", arguments: {} }))).toMatch(/either url/);
	expect(text(await client.callTool({ name: "crawl", arguments: { crawl_id: "nope" } }))).toMatch(/No crawl/);
}

describe("the built server", () => {
	it("serves the tools from the built file", async () => {
		const dir = await mkdtemp(join(tmpdir(), "crawler-test-"));
		const client = new Client({ name: "test", version: "1" });
		await client.connect(new StdioClientTransport({ command: process.execPath, args: ["dist/crawler.mjs"], env: { ...process.env, CRAWLER_DATA: dir } as Record<string, string> }));
		await exercise(client);
		await client.close();
		await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
	});
	it.skipIf(!findBrowser())("runs a page's JavaScript with the installed browser", async () => {
		const out = await nodePlatform().render!("data:text/html,<div id=a></div><script>a.textContent='made'+'-by-js'</script>");
		expect(out).toContain("<div id=\"a\">made-by-js</div>");
	});
});
