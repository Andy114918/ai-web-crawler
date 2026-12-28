import { describe, expect, it } from "vitest";
import { extract } from "../src/html";
import { filler, html } from "./helpers";

const md = (body: string) => extract(html("t", `<main>${filler}${body}</main>`), "https://ex.com/docs/page").markdown.split(/mistaken for an empty shell\.\s*/).pop();

describe("HTML to Markdown", () => {
	it("keeps the article and drops menus, ads, scripts and hidden text", () => {
		const r = extract(html("Hi", `<nav><a href="/x">Menu</a></nav><div class="cookie-banner">Cookies!</div><main><h1>Hello</h1>${filler}<script>evil()</script><p hidden>secret</p></main><footer>Foot</footer>`), "https://ex.com/");
		expect(r.markdown).toMatch(/^# Hello/);
		expect(r.markdown).not.toMatch(/Menu|Cookies|evil|secret|Foot/);
		expect(r.links).toEqual(["https://ex.com/x"]);
	});
	it("handles inline formatting and relative links", () => {
		expect(md('<p>Read <b>this</b> <i>now</i>, see <a href="../a?utm_source=z#s">the guide</a> and <code>x = 1</code>.</p>')).toBe("Read **this** *now*, see [the guide](https://ex.com/a) and `x = 1`.");
	});
	it("turns a linked picture into a plain link", () => {
		expect(md('<p><a href="/ci"><img src="/b.svg" alt="Build passing"></a></p>')).toBe("[Build passing](https://ex.com/ci)");
	});
	it("keeps the parts of a linked card and neighbouring links apart", () => {
		expect(md('<div><a href="/n"><span>LIVE</span><h2>Big news</h2><p>Details</p></a></div>')).toBe("[LIVE – Big news – Details](https://ex.com/n)");
		expect(md('<p><a href="/a">A</a><a href="/b">B</a></p>')).toBe("[A](https://ex.com/a) [B](https://ex.com/b)");
	});
	it("drops section-link marks from headings", () => {
		expect(md('<h2>Usage<a href="/docs/page/x#u">¶</a></h2><h3>Notes¶</h3>')).toBe("## Usage\n\n### Notes");
	});
	it("handles nested lists", () => {
		expect(md("<ul><li>One<ul><li>Inner</li></ul></li><li>Two</li></ul><ol start=3><li>C</li><li>D</li></ol>")).toBe("- One\n  - Inner\n- Two\n\n3. C\n4. D");
	});
	it("handles three levels and lists with paragraphs", () => {
		expect(md("<ul>\n <li><p>A</p>\n <ul>\n <li>B\n <ul><li>C</li></ul></li></ul></li>\n</ul>")).toBe("- A\n  - B\n    - C");
	});
	it("handles tables and escapes pipes", () => {
		expect(md("<table><thead><tr><th>Plan</th><th>Price</th></tr></thead><tbody><tr><td>A|B</td><td>$5</td></tr></tbody></table>")).toBe("| Plan | Price |\n| --- | --- |\n| A\\|B | $5 |");
	});
	it("keeps columns lined up when cells are merged", () => {
		expect(md('<table><tr><th rowspan="2">Name</th><th colspan="2">Height</th><th rowspan="2">City</th></tr><tr><th>m</th><th>ft</th></tr><tr><td>A</td><td>1</td><td>3</td><td rowspan="2">Dubai</td></tr><tr><td>B</td><td>2</td><td>6</td></tr></table>'))
			.toBe("| Name | Height m | Height ft | City |\n| --- | --- | --- | --- |\n| A | 1 | 3 | Dubai |\n| B | 2 | 6 | Dubai |");
	});
	it("survives absurd spans", () => {
		expect(md('<table><tr><td colspan="999999" rowspan="999999">x</td><td>y</td></tr><tr><td>z</td></tr></table>')!.length).toBeLessThan(2000);
	});
	it("keeps code indentation", () => {
		expect(md('<pre><code class="language-py">def f():\n    return  1\n\n\n\nf()</code></pre>')).toBe("```py\ndef f():\n    return  1\n\n\n\nf()\n```");
	});
	it("reads metadata and JSON-LD", () => {
		const r = extract(html("Doc | Site", `<main>${filler}</main>`, '<meta property="og:title" content="Doc"><meta name="description" content="About"><link rel="canonical" href="/c"><script type="application/ld+json">{"@type":"Product","name":"X"}</script><script type="application/ld+json">{bad</script>'), "https://ex.com/p");
		expect(r).toMatchObject({ title: "Doc", description: "About", canonical: "https://ex.com/c", structuredData: [{ "@type": "Product", name: "X" }], needsBrowser: false });
	});
	it("notices pages that are empty without JavaScript", () => {
		expect(extract(html("App", '<div id="root"></div><script src="/app.js"></script>'), "https://ex.com/").needsBrowser).toBe(true);
	});
	it("falls back to the whole body when <main> is nearly empty", () => {
		expect(extract(html("t", `<main></main><div>${filler}</div>`), "https://ex.com/").markdown).toContain("realistic");
	});
	it("survives very deep nesting", () => {
		expect(extract(html("t", `${"<div>".repeat(3000)}deep${"</div>".repeat(3000)}`), "https://ex.com/").markdown).toBe("deep");
	});
});
