import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import { findBrowser, nodePlatform, readSiteRules, saveFiles } from "../src/node";
import { setup } from "../src/setup";
import { readTables, toCsv } from "../src/tables";
import { fakeWeb, filler, html } from "./helpers";

const S = "https://site.com";
const temp = () => mkdtempSync(join(tmpdir(), "crawler-"));

describe("tables", () => {
	it("reads tables with their headings, links and escaped pipes", async () => {
		const w = fakeWeb({ [`${S}/t`]: html("T", `<main>${filler}<h2>Plans</h2><table><tr><th>Name</th><th>Price</th></tr><tr><td><a href="/pro">Pro|X</a></td><td>$5</td></tr><tr><td>Free</td></tr></table></main>`) });
		expect(readTables((await w.crawler.scrape(`${S}/t`)).page.markdown)).toEqual([{ heading: "Plans", columns: ["Name", "Price"], rows: [["Pro|X", "$5"], ["Free", ""]] }]);
	});
	it("ignores tables shown as code", () => expect(readTables("```\n| a | b |\n| --- | --- |\n| 1 | 2 |\n```")).toEqual([]));
	it("writes CSV that can't run as a formula", () => {
		expect(toCsv([["a", 'say "hi", ok'], ['=HYPERLINK("x")', "-5.2"], ["+1 (555)", 3]])).toBe('a,"say ""hi"", ok"\r\n"\'=HYPERLINK(""x"")",-5.2\r\n\'+1 (555),3\r\n');
	});
});

describe("export", () => {
	it("writes saved pages of one site, and only inside the export folder", async () => {
		const root = temp();
		const w = fakeWeb({ [`${S}/docs/a`]: html("A é", filler), [`${S}/b`]: html("B", filler), "https://other.com/c": html("C", filler) }, { saveFiles: (f, files) => saveFiles(root, f, files) });
		await w.crawler.scrapeMany([`${S}/docs/a`, `${S}/b`, "https://other.com/c"]);
		const csv = await w.crawler.exportSaved({ site: "site.com", format: "csv", limit: 100 });
		expect(csv.count).toBe(2);
		expect(readFileSync(csv.where, "utf8")).toMatch(/^\uFEFFurl,title.*\r\n/);
		const one = await w.crawler.exportSaved({ site: "site.com", path: "/docs/", format: "json", limit: 100 });
		expect(JSON.parse(readFileSync(one.where, "utf8"))).toMatchObject([{ url: `${S}/docs/a`, title: "A é" }]);
		const md = await w.crawler.exportSaved({ format: "markdown", limit: 100 });
		expect([md.count, existsSync(join(md.where, "site.com-docs-a.md"))]).toEqual([3, true]);
		await expect(w.crawler.exportSaved({ site: "nope.com", format: "csv", limit: 1 })).rejects.toThrow(/No saved pages/);
		const escaped = await saveFiles(root, "../../evil", [{ name: "../../../x.csv", text: "" }]);
		expect(relative(root, escaped)).not.toMatch(/^\.\./);
	});
});

describe("feeds and Hacker News", () => {
	it("reads RSS and Atom", async () => {
		const xml = { "content-type": "application/rss+xml" };
		const w = fakeWeb({
			[`${S}/rss`]: { headers: xml, body: `<?xml version="1.0"?><rss><channel><title>News</title><item><title>One &amp; two</title><link>/1</link><pubDate>Mon, 28 Dec 2026 10:00:00 GMT</pubDate><description><![CDATA[<p>Hello <b>there</b></p>]]></description></item></channel></rss>` },
			[`${S}/atom`]: { headers: { "content-type": "application/atom+xml" }, body: `<feed xmlns="http://www.w3.org/2005/Atom"><title>Blog</title><entry><title>Post</title><link rel="self" href="/no"/><link href="/p"/><updated>2026-12-01T00:00:00Z</updated></entry></feed>` },
		});
		expect((await w.crawler.scrape(`${S}/rss`)).page).toMatchObject({ title: "News", links: [`${S}/1`], markdown: `# News\n\n1 entries\n\n## One & two\n\n2026-12-28 · ${S}/1\n\nHello **there**` });
		expect((await w.crawler.scrape(`${S}/atom`)).page.markdown).toContain(`## Post\n\n2026-12-01 · ${S}/p`);
	});
	it("reads a discussion with nested replies", async () => {
		const c = (author: string, text: string, children: unknown[] = []) => ({ id: 1, type: "comment", author, text, created_at_i: 1_700_000_000, children });
		const w = fakeWeb({ "https://hn.algolia.com/api/v1/items/9": { body: JSON.stringify({ id: 9, type: "story", author: "pg", title: "Hi", url: "https://x.com/", points: 7, created_at_i: 1_700_000_000, children: [c("a", "Top", [c("b", "Reply")])] }) } });
		const { page } = await w.crawler.scrape("https://news.ycombinator.com/item?id=9");
		expect(page.markdown).toContain("**a** · 2023-11-14\n\nTop\n\n> **b** · 2023-11-14\n>\n> Reply");
	});
});

describe("the user's site rules", () => {
	const web = (siteRules: object) => fakeWeb({ [`${S}/a`]: html("A", filler), [`${S}/b`]: html("B", filler), "https://sub.site.com/x": html("X", filler), "https://notsite.com/": html("N", filler) }, { siteRules });
	it("never and only, subdomains included", async () => {
		await expect(web({ never: ["site.com"] }).crawler.scrape("https://sub.site.com/x")).rejects.toThrow(/never/);
		expect((await web({ never: ["site.com"] }).crawler.scrape("https://notsite.com/")).page.title).toBe("N");
		await expect(web({ only: ["www.site.com"] }).crawler.scrape("https://notsite.com/")).rejects.toThrow(/only/);
		expect((await web({ only: ["www.site.com"] }).crawler.scrape(`${S}/a`)).page.title).toBe("A");
	});
	it("own delay", async () => {
		const w = web({ delaySeconds: { "site.com": 30 } });
		const t = w.clock.now;
		await w.crawler.scrapeMany([`${S}/a`, `${S}/b`]);
		expect(w.clock.now - t).toBeGreaterThanOrEqual(30_000);
	});
	it("rejects a broken rules file instead of ignoring it", () => {
		const file = join(temp(), "rules.json");
		expect(readSiteRules(file)).toBeUndefined();
		writeFileSync(file, '{"never": "site.com"}');
		expect(() => readSiteRules(file)).toThrow(/lists/);
	});
});

describe("screenshots", () => {
	it("obeys robots.txt before opening a browser", async () => {
		let opened = false;
		const w = fakeWeb({ [`${S}/robots.txt`]: "User-agent: *\nDisallow: /x", [`${S}/x`]: "x" }, { screenshot: async () => ((opened = true), { data: new Uint8Array(), mimeType: "" }) });
		await expect(w.crawler.screenshot(`${S}/x`, { width: 1, height: 1 })).rejects.toThrow(/robots/);
		expect(opened).toBe(false);
	});
	it.skipIf(!findBrowser())("takes a picture with the installed browser", async () => {
		const shot = await nodePlatform().screenshot!("data:text/html,<h1>Hi</h1>", { width: 640, height: 480 });
		expect(shot.mimeType).toMatch(/^image\/(jpeg|png)$/);
		expect(shot.data.length).toBeGreaterThan(1000);
	});
});

describe("setup", () => {
	const world = () => {
		const home = temp();
		mkdirSync(join(home, ".cursor"));
		mkdirSync(join(home, "Code"));
		const ran: string[][] = [];
		const lines: string[] = [];
		const o = { file: "C:\\x\\crawler.mjs", home, vscode: join(home, "Code"), log: (l: string) => void lines.push(l), claude: (a: string[]) => { ran.push(a); if (a[1] === "get") throw new Error("none"); return ""; } };
		return { home, ran, lines, o, cursor: join(home, ".cursor/mcp.json") };
	};
	it("adds the server, keeps other settings, and backs them up", () => {
		const w = world();
		writeFileSync(w.cursor, '\uFEFF{"mcpServers":{"other":{"command":"z"}},"x":1}');
		setup(w.o);
		expect(JSON.parse(readFileSync(w.cursor, "utf8"))).toEqual({ mcpServers: { other: { command: "z" }, "web-crawler": { command: "node", args: [w.o.file] } }, x: 1 });
		expect(existsSync(`${w.cursor}.before-web-crawler.bak`)).toBe(true);
		expect(JSON.parse(readFileSync(join(w.home, "Code/mcp.json"), "utf8")).servers["web-crawler"].type).toBe("stdio");
		expect(w.ran.at(-1)).toEqual(["mcp", "add", "--scope", "user", "web-crawler", "--", "node", w.o.file]);
		w.lines.length = 0;
		setup(w.o);
		expect(w.lines.filter((l) => /already connected/.test(l))).toHaveLength(2);
	});
	it("changes nothing on a dry run or when it can't read the file", () => {
		const w = world();
		writeFileSync(w.cursor, "{ // comment\n}");
		setup({ ...w.o, dryRun: true });
		setup({ ...w.o, claude: () => { throw new Error("ENOENT"); } });
		expect(readFileSync(w.cursor, "utf8")).toBe("{ // comment\n}");
		expect(w.lines.join("\n")).toMatch(/nothing was changed/);
	});
});
