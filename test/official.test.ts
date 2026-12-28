import { describe, expect, it } from "vitest";
import { officialSource } from "../src/official";
import { fakeWeb, filler, html } from "./helpers";

const json = (x: unknown) => ({ body: JSON.stringify(x), headers: { "content-type": "application/json" } });
const SO = "https://stackoverflow.com/questions/42/how-to-x";
const API = "https://api.stackexchange.com/2.3/questions/42";
const post = (body: string, score: number, more = {}) => ({ body, score, creation_date: 1_700_000_000, owner: { display_name: "Jos&#233;" }, ...more });

describe("official APIs", () => {
	it("knows which addresses have one", () => {
		const yes = [SO, "https://math.stackexchange.com/q/7", "https://mathoverflow.net/questions/1/x", "https://www.npmjs.com/package/@scope/pkg", "https://github.com/a/b"];
		const no = ["https://stackoverflow.com/", "https://stackoverflow.com.evil.com/questions/1", "https://www.npmjs.com/~user", "https://github.com/a", "https://github.com/a/b/issues", "https://github.com/topics/ai", "https://www.reddit.com/r/x"];
		expect(yes.filter((u) => !officialSource(u))).toEqual([]);
		expect(no.filter((u) => officialSource(u))).toEqual([]);
	});
	it("reads a question with the accepted answer first, and never touches the page", async () => {
		const w = fakeWeb({
			[`${API}?site=stackoverflow&filter=withbody`]: json({ items: [post("<p>Why <code>x</code>?</p>", 5, { title: "How &amp; why", tags: ["js"], answer_count: 2, link: SO })] }),
			[`${API}/answers?site=stackoverflow&filter=withbody&sort=votes&order=desc&pagesize=15`]: json({ items: [post("<p>Popular</p>", 90), post("<pre><code>a\n  b</code></pre>", 3, { is_accepted: true })] }),
		});
		const { page, note } = await w.crawler.scrape(SO);
		expect(page.title).toBe("How & why");
		expect(page.markdown).toContain("Why `x`?");
		expect(page.markdown).toContain("José");
		expect(page.markdown.indexOf("a\n  b")).toBeLessThan(page.markdown.indexOf("Popular"));
		expect(note).toContain("Stack Exchange API");
		expect(w.log.every((u) => u.startsWith("https://api.stackexchange.com/"))).toBe(true);
		expect((await w.crawler.scrape(SO)).source).toBe("saved copy");
	});
	it("falls back to the page, under its own robots.txt, when the API fails", async () => {
		const routes = { "https://api.github.com/repos/a/b": { status: 403 }, "https://github.com/a/b": html("a/b", `<main>${filler}</main>`) };
		expect((await fakeWeb(routes).crawler.scrape("https://github.com/a/b")).page.markdown).toContain("realistic");
		await expect(fakeWeb({ ...routes, "https://github.com/robots.txt": "User-agent: *\nDisallow: /" }).crawler.scrape("https://github.com/a/b")).rejects.toThrow(/robots/);
	});
	it("reads npm packages", async () => {
		const w = fakeWeb({ "https://registry.npmjs.org/@s%2Fp": json({ name: "@s/p", description: "D", readme: "# Hi", license: "MIT", "dist-tags": { latest: "2.0.0" }, time: { "2.0.0": "2026-01-02T00:00:00Z" }, versions: { "2.0.0": { dependencies: { z: "^1" } } } }) });
		expect((await w.crawler.scrape("https://www.npmjs.com/package/@s/p")).page.markdown).toBe("# @s/p\n\nD\n\n- Latest version: 2.0.0 (2026-01-02)\n- License: MIT\n- Dependencies: z ^1\n\n## README\n\n# Hi");
	});
});
