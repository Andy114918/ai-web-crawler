import { gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { diff } from "../src/crawler";
import { assertPublicUrl, isPrivateIp, normalizeUrl, pathMatches } from "../src/url";
import { fakeWeb, filler, html } from "./helpers";

const page = (title: string, links: string[] = []) => html(title, `<main><h1>${title}</h1>${filler}${links.map((l) => `<a href="${l}">${l}</a>`).join(" ")}</main>`);
const S = "https://site.com";

describe("addresses", () => {
	it("refuses private and local targets, however they are written", () => {
		for (const u of ["http://localhost/", "http://127.0.0.1/", "http://2130706433/", "http://0x7f.1/", "http://10.1.2.3/", "http://169.254.169.254/latest", "http://[::1]/", "http://[::ffff:10.0.0.1]/", "http://[fd00::1]/", "http://router/", "http://nas.local/", "http://localhost./", "file:///etc/passwd", "http://u:p@ex.com/"])
			expect(() => assertPublicUrl(new URL(u).href), u).toThrow();
		expect(assertPublicUrl("https://ex.com/").host).toBe("ex.com");
		expect(isPrivateIp("8.8.8.8")).toBe(false);
		expect(isPrivateIp("2606:4700::1111")).toBe(false);
		expect(isPrivateIp("64:ff9b::7f00:1")).toBe(true);
	});
	it("gives each page one address", () => expect(normalizeUrl("ex.com/a?utm_source=x&b=1#top")).toBe("https://ex.com/a?b=1"));
	it("filters paths", () => {
		expect(pathMatches(`${S}/docs/a`, ["/docs/"])).toBe(true);
		expect(pathMatches(`${S}/blog/x/2026`, ["/blog/*/2026"])).toBe(true);
		expect(pathMatches(`${S}/blog/x`, ["docs"])).toBe(false);
	});
});

describe("scrape", () => {
	it("uses the saved copy, then asks only whether the page changed", async () => {
		let sent: Record<string, string> = {};
		const w = fakeWeb({ [`${S}/a`]: (h) => ((sent = h), h["if-none-match"] === '"v1"' ? { status: 304 } : { body: page("A"), headers: { etag: '"v1"' } }) });
		expect((await w.crawler.scrape(`${S}/a`)).source).toBe("new");
		expect((await w.crawler.scrape(`${S}/a`)).source).toBe("saved copy");
		expect(w.pages()).toHaveLength(1);
		w.clock.now += 25 * 3_600_000;
		const again = await w.crawler.scrape(`${S}/a`);
		expect(sent["if-none-match"]).toBe('"v1"');
		expect(again.source).toBe("unchanged since last visit");
		expect(again.page.markdown).toContain("# A");
		expect((await w.crawler.scrape(`${S}/a`)).source).toBe("saved copy");
	});
	it("obeys robots.txt, including after a redirect", async () => {
		const w = fakeWeb({
			[`${S}/robots.txt`]: { body: "User-agent: *\nDisallow: /private\n", headers: { "content-type": "text/plain" } },
			[`${S}/go`]: { status: 302, headers: { location: "/private/x" } }, [`${S}/private/x`]: page("X"),
		});
		await expect(w.crawler.scrape(`${S}/private/x`)).rejects.toThrow(/robots/);
		await expect(w.crawler.scrape(`${S}/go`)).rejects.toThrow(/robots/);
		expect(w.log).not.toContain(`${S}/private/x`);
	});
	it("lets a site block this crawler by name", async () => {
		const w = fakeWeb({ [`${S}/robots.txt`]: "User-agent: AIWebCrawler\nDisallow: /", [`${S}/`]: page("X") });
		await expect(w.crawler.scrape(S)).rejects.toThrow(/robots/);
	});
	it("stays out while robots.txt is failing", async () => {
		await expect(fakeWeb({ [`${S}/robots.txt`]: { status: 503 }, [`${S}/`]: page("X") }).crawler.scrape(S)).rejects.toThrow(/robots/);
	});
	it("does not follow a redirect into the local network", async () => {
		const w = fakeWeb({ [`${S}/a`]: { status: 302, headers: { location: "http://169.254.169.254/" } } });
		await expect(w.crawler.scrape(`${S}/a`)).rejects.toThrow(/private/);
		expect(w.log.some((u) => u.includes("169.254"))).toBe(false);
	});
	it("explains refusals and bot checks, and saves neither", async () => {
		const w = fakeWeb({ [`${S}/a`]: { status: 403 }, [`${S}/b`]: html("Just a moment...", "Checking your browser"), [`${S}/c`]: html("Client Challenge", "A required part of this site couldn't load.") });
		await expect(w.crawler.scrape(`${S}/a`)).rejects.toThrow(/refuses/);
		await expect(w.crawler.scrape(`${S}/b`)).rejects.toThrow(/bot check/);
		await expect(w.crawler.scrape(`${S}/c`)).rejects.toThrow(/bot check/);
		expect(await w.crawler.store.search("checking", undefined, 5)).toEqual([]);
	});
	it("opens a browser only for pages that need one", async () => {
		const rendered: string[] = [];
		const w = fakeWeb({ [`${S}/app`]: html("App", "<div id=root></div><script src=a.js></script>"), [`${S}/plain`]: page("P") }, { render: async (u) => (rendered.push(u), page("Rendered")) });
		expect((await w.crawler.scrape(`${S}/app`)).page.markdown).toContain("Rendered");
		await w.crawler.scrape(`${S}/plain`);
		expect(rendered).toEqual([`${S}/app`]);
	});
	it("does not store the menus version over the clean one", async () => {
		const w = fakeWeb({ [`${S}/a`]: html("A", `<nav>Menu</nav><main>${filler}</main>`) });
		await w.crawler.scrape(`${S}/a`);
		expect((await w.crawler.scrape(`${S}/a`, { onlyMain: false })).page.markdown).toContain("Menu");
		expect((await w.crawler.scrape(`${S}/a`)).page.markdown).not.toContain("Menu");
	});
	it("one bad page does not stop a batch", async () => {
		const r = await fakeWeb({ [`${S}/a`]: page("A") }).crawler.scrapeMany([`${S}/a`, `${S}/nope`, "http://localhost/", "::"]);
		expect(r.map((x) => "error" in x)).toEqual([false, true, true, true]);
	});
	it("decodes older character sets", async () => {
		const w = fakeWeb({ [`${S}/a`]: { body: Buffer.from(page("Café"), "latin1"), headers: { "content-type": "text/html; charset=iso-8859-1" } } });
		expect((await w.crawler.scrape(`${S}/a`)).page.title).toBe("Café");
	});
	it("refuses oversized pages", async () => {
		await expect(fakeWeb({ [`${S}/a`]: "x".repeat(5_000_001) }).crawler.scrape(`${S}/a`)).rejects.toThrow(/5 MB/);
	});
});

describe("crawl", () => {
	const site = () => ({
		[`${S}/`]: page("Home", ["/a", "/b", "https://other.com/", "/pic.png", "/out", "/dup"]), [`${S}/a`]: page("A", ["/a/deep", "/"]), [`${S}/b`]: page("B"),
		[`${S}/a/deep`]: page("Deep", ["/a/deep/er"]), [`${S}/a/deep/er`]: page("Deeper"), [`${S}/out`]: { status: 301, headers: { location: "https://other.com/x" } },
		"https://other.com/x": page("Other"), [`${S}/dup`]: { status: 301, headers: { location: "/a" } },
	});
	it("stays on the site, skips files and duplicates, respects depth", async () => {
		const r = await fakeWeb(site()).crawler.startCrawl(S, { maxDepth: 2, maxPages: 50 });
		expect(r.pages.map((p) => p.page.title).sort()).toEqual(["A", "B", "Deep", "Home"]);
		expect(r.failed).toEqual([{ url: `${S}/out`, error: expect.stringContaining("another site") }]);
		expect(r.finished).toBe(true);
	});
	it("runs in steps and reads nothing twice", async () => {
		const w = fakeWeb(site(), { limits: { requests: 100, pagesPerCall: 2, concurrency: 2 } });
		let r = await w.crawler.startCrawl(S, { maxPages: 50 });
		const titles = r.pages.map((p) => p.page.title);
		while (!r.finished) titles.push(...(r = await w.crawler.continueCrawl(r.id)).pages.map((p) => p.page.title));
		expect(titles.sort()).toEqual(["A", "B", "Deep", "Deeper", "Home"]);
	});
	it("stops at the page limit and can be extended", async () => {
		const w = fakeWeb(site());
		const r = await w.crawler.startCrawl(S, { maxPages: 2 });
		expect([r.done, r.finished, r.reachedMax]).toEqual([2, true, true]);
		expect((await w.crawler.continueCrawl(r.id, 1)).done).toBe(3);
	});
	it("never exceeds the request allowance, and picks up where it stopped", async () => {
		const w = fakeWeb(site(), { limits: { requests: 6, pagesPerCall: 20, concurrency: 2 } });
		let r = await w.crawler.startCrawl(S, { maxPages: 50 });
		expect(w.log.length).toBeLessThanOrEqual(6);
		const titles = r.pages.map((p) => p.page.title);
		for (let i = 0; i < 9 && !r.finished; i++) titles.push(...(r = await w.crawler.continueCrawl(r.id)).pages.map((p) => p.page.title));
		expect(titles.sort()).toEqual(["A", "B", "Deep", "Deeper", "Home"]);
	});
	it("reads sitemap pages that nothing links to, once links run out", async () => {
		const routes = { ...site(), [`${S}/sitemap.xml`]: `<urlset><url><loc>${S}/orphan</loc></url><url><loc>${S}/a</loc></url><url><loc>https://other.com/z</loc></url></urlset>`, [`${S}/orphan`]: page("Orphan") };
		const titles = async (o: object) => (await fakeWeb(routes).crawler.startCrawl(S, { maxPages: 50, ...o })).pages.map((p) => p.page.title).sort();
		expect(await titles({})).toEqual(["A", "B", "Deep", "Deeper", "Home", "Orphan"]);
		expect(await titles({ sitemap: false })).not.toContain("Orphan");
		expect(await titles({ maxDepth: 0 })).toEqual(["Home"]);
	});
	it("tries a busy site once more, but not when asked to stay away longer", async () => {
		let hits = 0;
		const busy = (retry: string) => fakeWeb({ [`${S}/a`]: () => (hits++ ? page("A") : { status: 503, headers: { "retry-after": retry } }) });
		expect((await busy("3").crawler.scrape(`${S}/a`)).page.title).toBe("A");
		hits = 0;
		await expect(busy("600").crawler.scrape(`${S}/a`)).rejects.toThrow(/503/);
		expect(hits).toBe(1);
	});
	it("honours crawl-delay", async () => {
		const w = fakeWeb({ ...site(), [`${S}/robots.txt`]: "User-agent: *\nCrawl-delay: 5" });
		const t = w.clock.now;
		await w.crawler.startCrawl(S, { maxPages: 3 });
		expect(w.clock.now - t).toBeGreaterThanOrEqual(10_000);
	});
});

describe("map, search and changes", () => {
	it("reads nested and gzipped sitemaps", async () => {
		const w = fakeWeb({
			[`${S}/robots.txt`]: `Sitemap: ${S}/index.xml\nUser-agent: *\nDisallow: /hidden`,
			[`${S}/index.xml`]: `<sitemapindex><sitemap><loc>${S}/one.xml.gz</loc></sitemap></sitemapindex>`,
			[`${S}/one.xml.gz`]: { body: gzipSync(`<urlset><url><loc>${S}/pricing?a=1&amp;b=2</loc></url><url><loc>${S}/hidden</loc></url><url><loc>https://evil.com/</loc></url></urlset>`) },
			[`${S}/`]: page("Home", ["/about"]),
		});
		expect((await w.crawler.map(S)).urls.sort()).toEqual([`${S}/`, `${S}/about`, `${S}/pricing?a=1&b=2`]);
		expect((await w.crawler.map(S, { search: "pricing plans" })).urls).toEqual([`${S}/pricing?a=1&b=2`]);
	});
	it("shows what changed and searches the newest text only", async () => {
		const body = (p: string) => html("Plans", `<main>${filler}<p>Pro costs ${p}</p></main>`);
		const w = fakeWeb({ [`${S}/p`]: body("nineteen") });
		expect((await w.crawler.changes(`${S}/p`)).first).toBe(true);
		expect((await w.crawler.changes(`${S}/p`)).source).toBe("unchanged since last visit");
		w.routes[`${S}/p`] = body("twentynine");
		expect(await w.crawler.changes(`${S}/p`)).toMatchObject({ added: ["Pro costs twentynine"], removed: ["Pro costs nineteen"] });
		expect(await w.crawler.store.search("nineteen", undefined, 5)).toEqual([]);
		expect(await w.crawler.store.search("twentynine", "site.com", 5)).toHaveLength(1);
		expect(await w.crawler.store.search("twentynine", "other.com", 5)).toEqual([]);
		expect(await w.crawler.store.search('" OR * (', undefined, 5)).toBeDefined();
	});
	it("diff counts repeats", () => expect(diff("a\nb\nb", "b\nc")).toEqual({ added: ["c"], removed: ["a", "b"] }));
});
