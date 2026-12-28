import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { capture } from "../src/browser";
import { carriesSecret, type Exchange, findLists, flatten, pager, records, withSettings } from "../src/data";
import { findBrowser, saveFiles } from "../src/node";
import { fakeWeb, filler, html } from "./helpers";

const S = "https://site.com";
const json = (x: unknown) => ({ body: JSON.stringify(x), headers: { "content-type": "application/json" } });
const x = (url: string, response: unknown, more: Partial<Exchange> = {}): Exchange => ({ url, method: "GET", headers: {}, body: "", response: JSON.stringify(response), ...more });
const jobs = (from: number, n: number) => Array.from({ length: n }, (_, i) => ({ id: from + i, title: `Engineer number ${from + i}`, location: { name: "Chicago" }, tags: ["a", "b"], html: "<p>Hi</p>", none: null }));
const page = html("Jobs", `<main>${filler}<ul><li>Engineer number 0</li><li>Engineer number 1</li></ul></main>`);

describe("reading JSON", () => {
	it("finds lists, also grouped ones, and reads them back by path", () => {
		const doc = { meta: { total: 3 }, teams: [{ name: "A", jobs: jobs(0, 2) }, { name: "B", jobs: jobs(2, 1) }] };
		expect(findLists(doc as any).map((l) => [l.path.join("."), l.items.length])).toEqual([["teams", 2], ["teams.*.jobs", 3]]);
		expect(records(doc as any, ["teams", "*", "jobs"])!.map((r) => r.id)).toEqual([0, 1, 2]);
		expect(records(doc as any, ["gone"])).toBeUndefined();
	});
	it("flattens records", () => expect(flatten(jobs(1, 1)[0] as any)).toEqual({ id: 1, title: "Engineer number 1", "location.name": "Chicago", tags: "a; b", html: "Hi" }));
	it("spots keys and logins, but not visitor cookies", () => {
		const secret = (m: Partial<Exchange>) => carriesSecret(x(m.url ?? `${S}/api`, [], m));
		for (const m of <Partial<Exchange>[]>[{ headers: { Authorization: "Bearer x" } }, { headers: { "x-algolia-api-key": "k" } }, { url: `${S}/api?access_token=1` }, { url: `${S}/api?key=1` }, { body: '{"a":{"apiKey":"k"}}' }, { body: "a=b" }])
			expect(secret(m), JSON.stringify(m)).toBe(true);
		for (const m of <Partial<Exchange>[]>[{ headers: { Cookie: "v=1", "X-CSRF-Token": "t" } }, { url: `${S}/api?keyword=x&page=1` }, { body: '{"searchText":"","limit":20}' }]) expect(secret(m), JSON.stringify(m)).toBe(false);
	});
	it("changes settings without leaving the address", () => {
		const r = { kind: "request" as const, url: `${S}/api?offset=0&q=a`, body: "" };
		expect(withSettings(r, { q: "b c", offset: 20 }).url).toBe(`${S}/api?offset=20&q=b+c`);
		expect(pager(r)).toEqual({ name: "offset", value: 0, byRows: true });
		const p = { kind: "request" as const, url: `${S}/api`, body: '{"q":"","page":{"pageNumber":1}}' };
		expect(pager(p)).toMatchObject({ name: "page.pageNumber", byRows: false });
		expect(withSettings(p, { "page.pageNumber": 2, q: "z" }).body).toBe('{"q":"z","page":{"pageNumber":2}}');
		expect(() => withSettings(r, { api_key: "x" })).toThrow(/public/);
		expect(() => withSettings(p, { "__proto__.x": 1 })).toThrow(/not a setting/);
	});
});

describe("find and get data", () => {
	const api = (offset: number) => `${S}/api/jobs?limit=2&offset=${offset}`;
	const world = (routes = {}, exchanges: Exchange[] = [x("https://www.google-analytics.com/x", jobs(0, 50)), x(`${S}/api/menu`, [{ a: 1, b: 2 }]), x(api(0), { data: { jobs: jobs(0, 2) } })]) => {
		let opened = 0;
		const root = mkdtempSync(join(tmpdir(), "crawler-"));
		const w = fakeWeb(
			{ [`${S}/careers`]: page, [`${S}/api/menu`]: json([{ a: 1, b: 2 }]), [api(0)]: json({ data: { jobs: jobs(0, 2) } }), [api(2)]: json({ data: { jobs: jobs(2, 2) } }), [api(4)]: json({ data: { jobs: jobs(4, 1) } }), [api(5)]: json({ data: { jobs: [] } }), ...routes },
			{ capture: async (url) => (opened++, { url, html: page, exchanges }), saveFiles: (f, files) => saveFiles(root, f, files) },
		);
		return { ...w, opened: () => opened };
	};

	it("picks the list shown on the page, remembers it, and follows its pages", async () => {
		const w = world();
		const r = await w.crawler.findData(`${S}/careers`);
		expect(r.found[0]).toMatchObject({ reusable: true, recipe: { path: ["data", "jobs"], count: 2, url: api(0) } });
		expect(r.found.some((f) => f.recipe.url.includes("google"))).toBe(false);
		expect((await w.crawler.findData(`${S}/careers`)).remembered).toBe(true);
		const got = await w.crawler.getData(r.found[0].recipe.id, { pages: 10 });
		expect(got.rows.map((j) => j.id)).toEqual([0, 1, 2, 3, 4]);
		expect(got.more).toBe(false);
		expect(w.opened()).toBe(1);
		const file = await w.crawler.saveRows("jobs", got.rows, ["id", "title"], "csv");
		expect(existsSync(file) && readFileSync(file, "utf8")).toContain("4,Engineer number 4");
	});
	it("lists pages of the same data once", async () => {
		const r = await world({}, [x(api(0), { data: { jobs: jobs(0, 2) } }), x(api(2), { data: { jobs: jobs(2, 2) } })]).crawler.findData(`${S}/careers`);
		expect(r.found.map((f) => f.recipe.url)).toEqual([api(0)]);
	});
	it("uses a job board's own API when it has one, without opening the page", async () => {
		const w = fakeWeb({ "https://api.ashbyhq.com/posting-api/job-board/acme?includeCompensation=true": json({ jobs: jobs(0, 4) }), "https://boards-api.greenhouse.io/v1/boards/acme/jobs": json({ jobs: jobs(0, 1) }), "https://api.eu.lever.co/v0/postings/acme?mode=json": json(jobs(0, 2)) });
		const count = async (u: string) => (await w.crawler.findData(u)).found.map((f) => [f.recipe.official, f.recipe.count]);
		expect(await count("https://jobs.ashbyhq.com/acme")).toEqual([["Ashby's job posting API", 4]]);
		expect(await count("https://job-boards.greenhouse.io/acme")).toEqual([["Greenhouse's job board API", 1]]);
		expect(await count("https://jobs.eu.lever.co/acme/")).toEqual([["Lever's postings API", 2]]);
		expect(w.log).toHaveLength(3);
	});
	it("shows but never repeats or saves a request that carries a key", async () => {
		const w = world({}, [x(`${S}/private?token=abc`, jobs(0, 3)), x(`${S}/keyed`, jobs(5, 3), { headers: { "X-Api-Key": "k" } })]);
		const r = await w.crawler.findData(`${S}/careers`);
		expect(r.found.map((f) => f.reusable)).toEqual([false, false]);
		expect(r.found[0].why).toMatch(/key or session/);
		expect(w.log.filter((u) => /private|keyed/.test(u))).toEqual([]);
		expect(await w.crawler.store.recipes()).toEqual([]);
	});
	it("obeys robots.txt on the page and on the data address", async () => {
		const blocked = world({ [`${S}/robots.txt`]: "User-agent: *\nDisallow: /careers" });
		await expect(blocked.crawler.findData(`${S}/careers`)).rejects.toThrow(/robots/);
		expect(blocked.opened()).toBe(0);
		const w = world({ "https://api.other.com/robots.txt": "User-agent: *\nDisallow: /", "https://api.other.com/jobs": json(jobs(0, 2)) }, [x("https://api.other.com/jobs", jobs(0, 2))]);
		expect((await w.crawler.findData(`${S}/careers`)).found[0]).toMatchObject({ reusable: false, why: expect.stringMatching(/robots/) });
		expect(w.log).not.toContain("https://api.other.com/jobs");
	});
	it("stops at a refusal instead of looking for another way in", async () => {
		const w = world();
		const { recipe } = (await w.crawler.findData(`${S}/careers`)).found[0];
		w.routes[api(0)] = { status: 403 };
		await expect(w.crawler.getData(recipe.id)).rejects.toThrow(/refuses/);
		expect(w.opened()).toBe(1);
	});
	it("finds the data again when the site moves it", async () => {
		const exchanges = [x(api(0), { data: { jobs: jobs(0, 2) } })];
		const w = world({}, exchanges);
		const { recipe } = (await w.crawler.findData(`${S}/careers`)).found[0];
		w.routes[api(0)] = { status: 404 };
		w.routes[`${S}/v2/jobs`] = json({ results: jobs(0, 2) });
		exchanges[0] = x(`${S}/v2/jobs`, { results: jobs(0, 2) });
		const got = await w.crawler.getData(recipe.id);
		expect([got.repaired, got.rows.length, got.recipe.url]).toEqual([true, 2, `${S}/v2/jobs`]);
	});
	it("reads data shipped inside the page, without a browser", async () => {
		const next = html("Jobs", `<main>${filler}Engineer number 0</main><script id="__NEXT_DATA__" type="application/json">${JSON.stringify({ props: { jobs: jobs(0, 3) } })}</script>`);
		const w = fakeWeb({ [`${S}/n`]: next });
		const r = await w.crawler.findData(`${S}/n`);
		expect(r.found[0].recipe).toMatchObject({ kind: "embedded", script: "__NEXT_DATA__", path: ["props", "jobs"], works: true });
		expect((await w.crawler.getData(r.found[0].recipe.id)).rows).toHaveLength(3);
	});
});

describe.skipIf(!findBrowser())("listening to a real browser", () => {
	it("captures what a page loads, including POST and lists that load on scroll", async () => {
		const server = createServer((req, res) => {
			if (req.url === "/") return res.setHeader("content-type", "text/html").end(`<body><div style="height:5000px">x</div><i id="end"></i><script>
				fetch("/a.json").then(r=>r.json()).then(d=>document.body.append(d[0].name));
				new IntersectionObserver((e,o)=>{ if(e[0].isIntersecting){ o.disconnect(); fetch("/b",{method:"POST",headers:{"content-type":"application/json"},body:'{"page":1}'}) } }).observe(end)</script></body>`);
			res.setHeader("content-type", "application/json").end(JSON.stringify([{ name: req.url, n: 1 }]));
		}).listen(0, "127.0.0.1");
		await new Promise((r) => server.once("listening", r));
		const profile = mkdtempSync(join(tmpdir(), "crawler-"));
		try {
			const got = await capture(findBrowser()!, ["--headless=new", "--disable-gpu", "--no-first-run", `--user-data-dir=${profile}`, ...(process.getuid?.() === 0 ? ["--no-sandbox"] : []), "--no-proxy-server"], `http://127.0.0.1:${(server.address() as any).port}/`);
			expect(got.html).toContain("/a.json</body>");
			expect(got.exchanges.map((e) => [e.method, new URL(e.url).pathname, e.body])).toEqual([["GET", "/a.json", ""], ["POST", "/b", '{"page":1}']]);
		} finally {
			server.close();
		}
	});
});
