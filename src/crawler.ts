/** The engine: fetch politely, extract, remember, and only redo what changed. */

import robotsParser from "robots-parser";
import { carriesSecret, embeddedJson, type Exchange, fieldsOf, findLists, flatten, isTracker, pager, parseJson, type Recipe, records, type Row, sameSource, score, withSettings } from "./data";
import { readFeed } from "./feed";
import { extract } from "./html";
import { officialData, officialSource } from "./official";
import type { CrawlOptions, CrawlState, Page, Store } from "./store";
import { type Table, toCsv } from "./tables";
import { assertPublicUrl, looksLikePage, normalizeUrl, pathMatches, sameSite } from "./url";

export const VERSION = "0.2.0";
/** Sites see this name and can allow or block it in robots.txt. */
export const BOT = "AIWebCrawler";
export const USER_AGENT = `${BOT}/${VERSION} (+https://github.com/Andy114918/ai-web-crawler)`;

const MAX_BYTES = 5_000_000;
/** npm answers with every version of a package at once. */
const MAX_API_BYTES = 40_000_000;
const MAX_MARKDOWN = 400_000;
const HOUR = 3_600_000;

export interface Platform {
	/** One request, redirects NOT followed. Must refuse private addresses. */
	fetch(url: string, init: { headers: Record<string, string>; signal: AbortSignal; redirect: "manual"; method?: string; body?: string }): Promise<Response>;
	/** Load the page in a real browser and return its final HTML, when one is available. */
	render?(url: string): Promise<string>;
	pdf?(bytes: Uint8Array): Promise<{ title: string; text: string }>;
	/** Load the page in a real browser and report the JSON it asked for. */
	capture?(url: string): Promise<{ url: string; html: string; exchanges: Exchange[] }>;
	/** A picture of the page as a visitor sees it. */
	screenshot?(url: string, size: { width: number; height: number }): Promise<{ data: Uint8Array; mimeType: string }>;
	/** Writes files into the user's export folder and returns where they went. */
	saveFiles?(folder: string, files: { name: string; text: string }[]): Promise<string>;
	/** The user's own limits, on top of robots.txt. */
	siteRules?: SiteRules;
	limits: {
		/** Outgoing requests allowed in one tool call. */
		requests: number;
		/** Pages one crawl call may read before handing back. */
		pagesPerCall: number;
		concurrency: number;
	};
	now?(): number;
	sleep?(ms: number): Promise<void>;
}

export interface SiteRules {
	/** Sites never to read. */
	never?: string[];
	/** When given, the only sites to read. */
	only?: string[];
	/** Seconds to wait between requests to a site. */
	delaySeconds?: Record<string, number>;
}

export interface ScrapeOptions {
	maxAgeHours?: number;
	render?: "auto" | "always" | "never";
	onlyMain?: boolean;
}

export type Source = "saved copy" | "unchanged since last visit" | "changed since last visit" | "new";
export interface Scraped {
	page: Page;
	source: Source;
	note?: string;
	before?: { markdown: string; checkedAt: number };
	/** Where redirects ended up, when the page was fetched live. */
	finalUrl?: string;
}
export interface Failure {
	url: string;
	error: string;
}

interface Raw {
	url: string;
	status: number;
	headers: Headers;
	bytes: Uint8Array;
}

/** A single tool call: tracks its request allowance and the pages waiting to be saved. */
interface Call {
	requests: number;
	save: Page[];
	touch: string[];
	robots: Map<string, Promise<Rules>>;
	hosts: Map<string, number>;
}
interface Rules {
	allowed(url: string): boolean;
	delay: number;
	sitemaps: string[];
}

export class OutOfRequests extends Error {}
/** The site answered, but the records are not where they used to be. */
class Changed extends Error {}

export interface FoundData {
	recipe: Recipe;
	sample: Row[];
	reusable: boolean;
	/** Why it can't be fetched directly. */
	why?: string;
}

export class Crawler {
	constructor(readonly store: Store, private platform: Platform) {}

	private now = () => this.platform.now?.() ?? Date.now();
	private sleep = (ms: number) => this.platform.sleep?.(ms) ?? new Promise<void>((r) => setTimeout(r, ms));
	private newCall = (): Call => ({ requests: this.platform.limits.requests, save: [], touch: [], robots: new Map(), hosts: new Map() });

	private async flush(call: Call) {
		// Two addresses can redirect to one page: keep the last copy of each.
		await this.store.savePages([...new Map(call.save.map((p) => [p.url, p])).values()]);
		await this.store.touch([...new Set(call.touch)], this.now());
		call.save = [];
		call.touch = [];
	}

	// ---- network -------------------------------------------------------------------------------

	private async request(call: Call, url: string, headers: Record<string, string>, maxBytes = MAX_BYTES, post?: string): Promise<Raw> {
		assertPublicUrl(url);
		this.checkSiteRules(url);
		if (call.requests-- <= 0) throw new OutOfRequests("Reached the request limit for one call. Ask again to continue.");
		const signal = AbortSignal.timeout(20_000);
		let res: Response;
		try {
			res = await this.platform.fetch(url, { headers: { "user-agent": USER_AGENT, "accept-language": "en;q=0.9,*;q=0.5", ...headers }, signal, redirect: "manual", ...(post === undefined ? {} : { method: "POST", body: post }) });
			return { url, status: res.status, headers: res.headers, bytes: await readBody(res, maxBytes) };
		} catch (err) {
			if (signal.aborted) throw new Error("The site took longer than 20 seconds to answer.");
			const cause = (err as { cause?: unknown }).cause;
			throw new Error(`Could not read the page: ${cause instanceof Error ? cause.message : err instanceof Error ? err.message : String(err)}`);
		}
	}

	private checkSiteRules(url: string) {
		const { never = [], only = [] } = this.platform.siteRules ?? {};
		const host = new URL(url).hostname;
		if (never.some((s) => onSite(host, s))) throw new Error(`${host} is on your "never" list (rules.json).`);
		if (only.length && !only.some((s) => onSite(host, s))) throw new Error(`${host} is not on your "only" list (rules.json).`);
	}

	private rules(call: Call, url: string): Promise<Rules> {
		const { origin } = new URL(url);
		let rules = call.robots.get(origin);
		if (!rules) call.robots.set(origin, (rules = this.loadRules(call, origin)));
		return rules;
	}

	private async loadRules(call: Call, origin: string): Promise<Rules> {
		let saved = await this.store.getRobots(origin, this.now());
		if (!saved) {
			let url = `${origin}/robots.txt`;
			let raw = await this.request(call, url, {});
			for (let i = 0; i < 4 && isRedirect(raw); i++) raw = await this.request(call, (url = new URL(raw.headers.get("location")!, url).href), {});
			saved = { status: raw.status, body: raw.status === 200 ? new TextDecoder().decode(raw.bytes.subarray(0, 500_000)) : "" };
			// A server error is temporary: don't remember it for a day.
			if (raw.status < 500) await this.store.saveRobots(origin, saved.status, saved.body, this.now());
		}
		// RFC 9309: no robots.txt (4xx) means allowed; a server error means stay out for now.
		if (saved.status >= 500) throw new Error(`${origin} could not serve its robots.txt (error ${saved.status}), so its rules are unknown. Try again later.`);
		const robots = robotsParser(`${origin}/robots.txt`, saved.body);
		return {
			allowed: (u) => robots.isAllowed(u, BOT) !== false,
			delay: Math.min((robots.getCrawlDelay(BOT) ?? 0) * 1000, 10_000),
			sitemaps: robots.getSitemaps(),
		};
	}

	private ownDelay(url: string): number {
		const host = new URL(url).hostname;
		return Math.max(0, ...Object.entries(this.platform.siteRules?.delaySeconds ?? {}).filter(([s]) => onSite(host, s)).map(([, sec]) => sec * 1000));
	}

	/** Spaces out requests to the same host. */
	private async politely(call: Call, url: string, delay: number) {
		const host = new URL(url).host;
		const now = this.now();
		const at = Math.max(now, call.hosts.get(host) ?? 0);
		call.hosts.set(host, at + Math.max(delay, 200));
		if (at > now) await this.sleep(at - now);
	}

	/** Follows redirects one hop at a time, checking the address and robots.txt at every hop. */
	private async get(call: Call, url: string, headers: Record<string, string> = {}): Promise<Raw> {
		let current = url;
		for (let hop = 0; hop < 6; hop++) {
			assertPublicUrl(current);
			const rules = await this.rules(call, current);
			if (!rules.allowed(current)) throw new Error("This site's robots.txt asks crawlers not to read this page.");
			await this.politely(call, current, Math.max(rules.delay, this.ownDelay(current)));
			// "Has it changed?" headers only make sense for the page they came from.
			let raw = await this.request(call, current, hop ? {} : headers);
			// "Busy, come back shortly": wait as long as the site asks (within reason) and try once more.
			if ([429, 502, 503, 504].includes(raw.status)) {
				const asked = Number(raw.headers.get("retry-after"));
				if (!(asked > 15)) {
					await this.sleep((asked || 2) * 1000);
					raw = await this.request(call, current, hop ? {} : headers);
				}
			}
			if (!isRedirect(raw)) return { ...raw, url: normalizeUrl(current) };
			current = new URL(raw.headers.get("location")!, current).href;
		}
		throw new Error("Too many redirects.");
	}

	// ---- scrape --------------------------------------------------------------------------------

	private async load(call: Call, url: string, saved: Page | undefined, opts: ScrapeOptions, now = this.now()): Promise<Scraped> {
		const { maxAgeHours = 24, render = "auto", onlyMain = true } = opts;
		const usable = onlyMain && saved && (render !== "always" || saved.rendered) ? saved : undefined;
		if (usable && now - usable.checkedAt < maxAgeHours * HOUR) return { page: usable, source: "saved copy" };

		const official = onlyMain && render !== "always" ? officialSource(url) : undefined;
		if (official) {
			try {
				return await this.loadOfficial(call, url, saved, official, now);
			} catch (err) {
				if (err instanceof OutOfRequests) throw err;
				// Over the API's limit, or not covered by it: read the page itself, under the page's rules.
			}
		}

		const headers: Record<string, string> = { accept: "text/html,application/xhtml+xml,application/pdf;q=0.9,text/plain;q=0.8,*/*;q=0.5" };
		// A browser-built page can change without its HTML shell changing, so a 304 proves nothing there.
		if (usable && !usable.rendered) {
			if (usable.etag) headers["if-none-match"] = usable.etag;
			if (usable.lastModified) headers["if-modified-since"] = usable.lastModified;
		}
		const raw = await this.get(call, url, headers);
		if (raw.status === 304 && usable) {
			call.touch.push(usable.url);
			return { page: { ...usable, checkedAt: now }, source: "unchanged since last visit" };
		}
		if (raw.status !== 200) throw new Error(explainStatus(raw.status));

		const { page, note, noindex } = await this.parse(raw, render, onlyMain, now);
		if (!onlyMain) return { page, source: "new", note, finalUrl: raw.url };
		// The page is stored under the address it was asked for, so the next request finds it.
		page.url = url;
		const { source, before } = compare(page, saved, now);
		if (!noindex) call.save.push(page);
		return { page, source, note, before, finalUrl: raw.url };
	}

	/** These are documented APIs meant for programs, so robots.txt, which is about pages, is not consulted. */
	private async loadOfficial(call: Call, url: string, saved: Page | undefined, read: NonNullable<ReturnType<typeof officialSource>>, now: number): Promise<Scraped> {
		const got = await read(async (api, accept = "application/json") => {
			await this.politely(call, api, 0);
			const raw = await this.request(call, api, { accept }, MAX_API_BYTES);
			if (raw.status !== 200) throw new Error(explainStatus(raw.status));
			return new TextDecoder().decode(raw.bytes);
		});
		const markdown = got.markdown.slice(0, MAX_MARKDOWN);
		const page: Page = {
			url, title: got.title, description: got.description, markdown, links: got.links.slice(0, 1500), structured: [], hash: await sha256(`${got.title}\n${markdown}`),
			etag: "", lastModified: "", rendered: false, nofollow: false, checkedAt: now, changedAt: null, previous: null,
		};
		const { source, before } = compare(page, saved, now);
		call.save.push(page);
		return { page, source, before, note: `Read through ${got.via}.` };
	}

	private async parse(raw: Raw, render: string, onlyMain: boolean, now: number): Promise<{ page: Page; note?: string; noindex: boolean }> {
		const type = (raw.headers.get("content-type") ?? "").toLowerCase();
		const page: Page = {
			url: raw.url, title: "", description: "", markdown: "", links: [], structured: [], hash: "", rendered: false, nofollow: false,
			etag: raw.headers.get("etag") ?? "", lastModified: raw.headers.get("last-modified") ?? "", checkedAt: now, changedAt: null, previous: null,
		};
		let note: string | undefined;
		let noindex = false;
		const isPdf = type.includes("application/pdf") || (raw.bytes[0] === 0x25 && raw.bytes[1] === 0x50 && raw.bytes[2] === 0x44 && raw.bytes[3] === 0x46);

		if (isPdf) {
			if (!this.platform.pdf) throw new Error("PDF reading is not available.");
			page.title = decodeURIComponent(new URL(raw.url).pathname.split("/").pop() || raw.url);
			const pdf = await this.platform.pdf(raw.bytes);
			page.markdown = pdf.text;
			if (pdf.title) page.title = pdf.title;
			if (!page.markdown.trim()) note = "This PDF has no text in it; it is probably a scan.";
		} else if (!type || /html|xml/.test(type)) {
			let html = decode(raw.bytes, type);
			const feed = /html/.test(type) ? undefined : readFeed(html, raw.url);
			if (feed) {
				Object.assign(page, { title: feed.title, markdown: feed.markdown, links: feed.links });
				page.hash = await sha256(page.title + "\n" + page.markdown);
				return { page, noindex };
			}
			let got = extract(html, raw.url, onlyMain);
			if (render === "always" && !this.platform.render) throw new Error("No browser is available to render this page. See \"Pages built with JavaScript\" in the README.");
			if (render === "always" || (render === "auto" && got.needsBrowser && this.platform.render)) {
				try {
					html = await this.platform.render!(raw.url);
					got = extract(html, raw.url, onlyMain);
					page.rendered = true;
				} catch (err) {
					if (render === "always") throw err;
					note = `This page seems to need a browser, but rendering failed: ${err instanceof Error ? err.message : err}`;
				}
			} else if (got.needsBrowser) note = "Very little text found. This page is probably built with JavaScript and needs a browser to read.";
			if (looksBlocked(got.title, got.markdown)) throw new Error("The site answered with a bot check instead of the page. This crawler does not try to get past those.");
			Object.assign(page, {
				title: got.title, description: got.description, markdown: got.markdown, links: got.links.slice(0, 1500), nofollow: got.nofollow,
				structured: JSON.stringify(got.structuredData).length < 200_000 ? got.structuredData : [],
			});
			noindex = got.noindex;
		} else if (/^text\/|json|javascript/.test(type)) {
			const body = decode(raw.bytes, type);
			page.title = new URL(raw.url).pathname.split("/").pop() || raw.url;
			page.markdown = /markdown|plain/.test(type) ? body : `\`\`\`\n${body}\n\`\`\``;
		} else throw new Error(`This address is a file (${type.split(";")[0]}), not a page that can be read as text.`);

		if (page.markdown.length > MAX_MARKDOWN) {
			page.markdown = page.markdown.slice(0, MAX_MARKDOWN);
			note = "Very long page: only the first 400,000 characters were kept.";
		}
		page.hash = await sha256(page.title + "\n" + page.markdown);
		return { page, note, noindex };
	}

	async scrape(input: string, opts: ScrapeOptions = {}): Promise<Scraped> {
		const [result] = await this.scrapeMany([input], opts);
		if ("error" in result) throw new Error(result.error);
		return result;
	}

	async scrapeMany(inputs: string[], opts: ScrapeOptions = {}): Promise<(Scraped | Failure)[]> {
		const call = this.newCall();
		const urls = inputs.map((u) => {
			try {
				return assertPublicUrl(normalizeUrl(u)).href;
			} catch (err) {
				return { url: u, error: err instanceof Error ? err.message : String(err) };
			}
		});
		const saved = await this.store.getPages(urls.filter((u) => typeof u === "string"));
		const out = await pool(urls, this.platform.limits.concurrency, async (u) => {
			if (typeof u !== "string") return u;
			try {
				return await this.load(call, u, saved.get(u), opts);
			} catch (err) {
				return { url: u, error: err instanceof Error ? err.message : String(err) };
			}
		});
		await this.flush(call);
		return out;
	}

	// ---- map -----------------------------------------------------------------------------------

	/** Reads the site's sitemaps, including nested and gzipped ones. Returns how many were usable. */
	private async readSitemaps(call: Call, start: string, add: (url: string) => void): Promise<number> {
		const rules = await this.rules(call, start);
		const queue = rules.sitemaps.length ? [...rules.sitemaps] : [new URL("/sitemap.xml", start).href];
		const seen = new Set<string>();
		let sitemaps = 0;
		while (queue.length && seen.size < 12 && call.requests > 6) {
			const url = queue.shift()!;
			if (seen.has(url)) continue;
			seen.add(url);
			try {
				const raw = await this.get(call, url);
				if (raw.status !== 200) continue;
				const xml = await gunzip(raw.bytes);
				const isIndex = /<sitemapindex[\s>]/i.test(xml.slice(0, 5000));
				if (!isIndex && !/<urlset[\s>]/i.test(xml.slice(0, 5000))) continue;
				sitemaps++;
				for (const [, loc] of xml.matchAll(/<loc>\s*(?:<!\[CDATA\[)?\s*([^<\]]+?)\s*(?:\]\]>)?\s*<\/loc>/gi)) {
					const href = loc.replace(/&amp;/g, "&");
					if (isIndex) queue.push(href);
					else add(href);
				}
			} catch {
				// A broken sitemap shouldn't stop the others.
			}
		}
		return sitemaps;
	}

	async map(input: string, opts: { search?: string; limit?: number; includeSubdomains?: boolean } = {}): Promise<{ urls: string[]; total: number; sitemaps: number; note?: string }> {
		const { limit = 100, includeSubdomains = false } = opts;
		const call = this.newCall();
		const start = assertPublicUrl(normalizeUrl(input)).href;
		const found = new Set<string>();
		const add = (u: string) => {
			if (found.size >= 20_000) return;
			try {
				const url = normalizeUrl(u, start);
				if (/^https?:/.test(url) && sameSite(url, start, includeSubdomains) && looksLikePage(url)) found.add(url);
			} catch {}
		};
		const rules = await this.rules(call, start);
		const sitemaps = await this.readSitemaps(call, start, add);
		let note: string | undefined;
		try {
			const saved = (await this.store.getPages([start])).get(start);
			const { page } = await this.load(call, start, saved, {});
			add(start);
			page.links.forEach(add);
		} catch (err) {
			if (!found.size) throw err;
			note = `The start page itself could not be read: ${err instanceof Error ? err.message : err}`;
		}
		await this.flush(call);
		let urls = [...found].filter((u) => new URL(u).origin !== new URL(start).origin || rules.allowed(u));
		if (opts.search) {
			const words = opts.search.toLowerCase().split(/\s+/).filter(Boolean);
			const score = (u: string) => words.filter((w) => u.toLowerCase().includes(w)).length;
			urls = urls.map((u) => [u, score(u)] as const).filter(([, s]) => s).sort((a, b) => b[1] - a[1]).map(([u]) => u);
		}
		return { urls: urls.slice(0, limit), total: urls.length, sitemaps, note };
	}

	// ---- crawl ---------------------------------------------------------------------------------

	async startCrawl(input: string, options: Partial<CrawlOptions> = {}) {
		const start = assertPublicUrl(normalizeUrl(input)).href;
		const state: CrawlState = {
			start, queue: [[start, 0]], seen: [start], done: 0,
			options: { maxPages: 10, maxDepth: 3, include: [], exclude: [], includeSubdomains: false, maxAgeHours: 24, sitemap: true, ...options },
		};
		return this.runCrawl(crypto.randomUUID().slice(0, 8), state);
	}

	/** `morePages` raises the original limit, so a finished crawl can also be extended. */
	async continueCrawl(id: string, morePages = 0) {
		const state = await this.store.getCrawl(id);
		if (!state) throw new Error(`No crawl with id ${id}. Crawls are kept for 7 days.`);
		state.options.maxPages += morePages;
		return this.runCrawl(id, state);
	}

	private async runCrawl(id: string, state: CrawlState) {
		const { options } = state;
		const { concurrency, pagesPerCall } = this.platform.limits;
		const call = this.newCall();
		const seen = new Set(state.seen);
		const pages: { page: Page; source: Source; depth: number }[] = [];
		const failed: Failure[] = [];
		const wanted = (u: string) =>
			sameSite(u, state.start, options.includeSubdomains) && looksLikePage(u) &&
			(!options.include.length || pathMatches(u, options.include)) && !(options.exclude.length && pathMatches(u, options.exclude));
		let attempts = 0;
		let limited = false;

		while (!limited && attempts < pagesPerCall && state.done < options.maxPages && call.requests > 2) {
			if (!state.queue.length) {
				// Links are used up: the sitemap may know pages nothing links to.
				if (state.sitemapRead || !options.sitemap || !options.maxDepth) break;
				if (call.requests < 20 && pages.length) break;
				state.sitemapRead = true;
				await this.readSitemaps(call, state.start, (found) => {
					try {
						const url = normalizeUrl(found);
						if (seen.size >= 5000 || seen.has(url) || !wanted(url)) return;
						seen.add(url);
						state.queue.push([url, 1]);
					} catch {}
				}).catch(() => {});
				continue;
			}
			const size = Math.min(concurrency, pagesPerCall - attempts, options.maxPages - state.done);
			const batch = state.queue.splice(0, size);
			attempts += batch.length;
			const saved = await this.store.getPages(batch.map(([u]) => u));
			await pool(batch, concurrency, async ([url, depth]) => {
				try {
					const { page, source, finalUrl = url } = await this.load(call, url, saved.get(url), { maxAgeHours: options.maxAgeHours });
					if (finalUrl !== url) {
						// The start page may move to its real home. Later pages may not lead off the site, or to a page already read.
						if (!depth) state.start = finalUrl;
						else if (!sameSite(finalUrl, state.start, options.includeSubdomains)) throw new Error(`Skipped: it redirects to another site (${finalUrl}).`);
						else if (seen.has(finalUrl)) return;
						seen.add(finalUrl);
					}
					state.done++;
					pages.push({ page, source, depth });
					if (depth >= options.maxDepth || page.nofollow) return;
					for (const link of page.links) {
						if (seen.size >= 5000) break;
						if (seen.has(link) || !wanted(link)) continue;
						seen.add(link);
						state.queue.push([link, depth + 1]);
					}
				} catch (err) {
					if (err instanceof OutOfRequests) {
						limited = true;
						state.queue.unshift([url, depth]);
					} else failed.push({ url, error: err instanceof Error ? err.message : String(err) });
				}
			});
		}
		await this.flush(call);
		state.seen = [...seen];
		await this.store.saveCrawl(id, state, this.now());
		const reachedMax = state.done >= options.maxPages;
		return { id, pages, failed, done: state.done, maxPages: options.maxPages, waiting: state.queue.length, reachedMax, finished: reachedMax || (!state.queue.length && (!!state.sitemapRead || !options.sitemap || !options.maxDepth)) };
	}

	// ---- data behind pages ---------------------------------------------------------------------

	/** Finds the lists of records a page is made from, and remembers how to get them again. */
	async findData(input: string, refresh = false): Promise<{ page: string; remembered: boolean; found: FoundData[]; note?: string }> {
		const page = assertPublicUrl(normalizeUrl(input)).href;
		const known = refresh ? [] : await this.store.recipes({ page });
		if (known.length && this.now() - known[0].savedAt < 30 * 24 * HOUR) return { page, remembered: true, found: known.map((recipe) => ({ recipe, sample: [], reusable: recipe.works })) };

		const call = this.newCall();
		const api = officialData(page);
		if (api) {
			const id = (await sha256(JSON.stringify([page, api.url]))).slice(0, 8);
			const recipe: Recipe = { id, page, kind: "request", method: "GET", url: api.url, body: "", script: "", path: api.path, fields: [], count: 0, savedAt: this.now(), works: true, official: api.name };
			// If this company isn't on the API, look behind the page as usual.
			const rows = await this.readRecipe(call, recipe).catch(() => []);
			if (rows.length) {
				Object.assign(recipe, { fields: fieldsOf(rows).slice(0, 60), count: rows.length });
				await this.store.saveRecipes(page, [recipe]);
				return { page, remembered: false, found: [{ recipe, sample: rows.slice(0, 3), reusable: true }] };
			}
		}
		// The same checks as for reading the page: address, robots.txt, redirects, refusals.
		const raw = await this.get(call, page, { accept: "text/html,*/*;q=0.5" });
		if (raw.status !== 200) throw new Error(explainStatus(raw.status));
		const own = decode(raw.bytes, raw.headers.get("content-type") ?? "");
		let html = own;
		let exchanges: Exchange[] = [];
		let note: string | undefined;
		if (/json/i.test(raw.headers.get("content-type") ?? "")) exchanges = [{ url: raw.url, method: "GET", headers: {}, body: "", response: own }];
		else if (this.platform.capture) {
			const seen = await this.platform.capture(raw.url);
			if (!sameSite(seen.url, raw.url, true)) throw new Error(`The page sent the browser to another site (${new URL(seen.url).hostname}).`);
			html = seen.html;
			exchanges = seen.exchanges;
		} else note = "No browser is available, so only data inside the page itself was checked. Install Chrome or Edge to find more.";
		const got = extract(html, raw.url, false);
		if (looksBlocked(got.title, got.markdown)) throw new Error("The site answered with a bot check instead of the page. This crawler does not try to get past those.");
		const text = got.markdown.toLowerCase();

		const candidates: { recipe: Recipe; rows: Row[]; value: number; secret: boolean }[] = [];
		const add = async (json: Parameters<typeof findLists>[0], base: Pick<Recipe, "kind" | "method" | "url" | "body" | "script">, secret: boolean) => {
			for (const { path, items } of findLists(json)) {
				const rows = items.map(flatten);
				const fields = fieldsOf(rows);
				if (fields.length < 2) continue;
				const id = (await sha256(JSON.stringify([page, base.method, base.url, base.body, base.script, path]))).slice(0, 8);
				candidates.push({ recipe: { ...base, id, page, path, fields: fields.slice(0, 60), count: rows.length, savedAt: this.now(), works: false }, rows, value: score(rows, fields, path, text), secret });
			}
		};
		for (const x of exchanges) {
			if ((x.method !== "GET" && x.method !== "POST") || !/^https?:/.test(x.url) || isTracker(x.url)) continue;
			const json = parseJson(x.response);
			if (json !== undefined) await add(json, { kind: "request", method: x.method, url: x.url, body: x.body, script: "" }, carriesSecret(x));
		}
		for (const { script, json } of embeddedJson(own)) await add(json, { kind: "embedded", method: "GET", url: page, body: "", script }, false);

		candidates.sort((a, b) => b.value - a.value);
		const best: typeof candidates = [];
		for (const c of candidates) {
			// The same records often arrive twice: in the page and by request, or once per filter.
			if (best.length < 5 && !best.some((b) => sameSource(b.recipe, c.recipe) || b.rows.length === c.rows.length && JSON.stringify(b.rows[0]) === JSON.stringify(c.rows[0]))) best.push(c);
		}
		const found: FoundData[] = [];
		for (const { recipe, rows, secret } of best) {
			let why: string | undefined;
			if (secret) why = "the page uses a key or session to get it";
			else {
				try {
					recipe.works = !!(await this.readRecipe(call, recipe)).length;
					if (!recipe.works) why = "asking for it directly returned nothing";
				} catch (err) {
					if (err instanceof OutOfRequests) throw err;
					why = err instanceof Error ? err.message.replace(/\.$/, "") : String(err);
				}
			}
			found.push({ recipe, sample: rows.slice(0, 3), reusable: recipe.works, why });
		}
		const keep = found.filter((f) => f.reusable).map((f) => f.recipe);
		await this.store.saveRecipes(page, keep);
		return { page, remembered: false, found, note };
	}

	private async readRecipe(call: Call, r: Recipe): Promise<Row[]> {
		let json: ReturnType<typeof parseJson>;
		if (r.kind === "embedded") {
			const raw = await this.get(call, r.url, { accept: "text/html" });
			if (raw.status !== 200) throw new Error(explainStatus(raw.status));
			json = embeddedJson(decode(raw.bytes, raw.headers.get("content-type") ?? "")).find((s) => s.script === r.script)?.json;
		} else if (r.official) {
			// A documented API for programs, so robots.txt, which is about pages, is not consulted.
			assertPublicUrl(r.url);
			await this.politely(call, r.url, this.ownDelay(r.url));
			const raw = await this.request(call, r.url, { accept: "application/json" }, MAX_API_BYTES);
			if (raw.status !== 200) throw new Error(explainStatus(raw.status));
			json = parseJson(decode(raw.bytes, "application/json"));
		} else if (r.method === "GET") {
			const raw = await this.get(call, r.url, { accept: "application/json" });
			if (raw.status !== 200) throw new Error(explainStatus(raw.status));
			json = parseJson(decode(raw.bytes, raw.headers.get("content-type") ?? ""));
		} else {
			// The page itself sends this request just by being opened, so it only reads. Redirects are not followed.
			const rules = await this.rules(call, r.url);
			if (!rules.allowed(r.url)) throw new Error("This site's robots.txt asks crawlers not to read this address.");
			await this.politely(call, r.url, Math.max(rules.delay, this.ownDelay(r.url)));
			const raw = await this.request(call, r.url, { accept: "application/json", "content-type": "application/json" }, MAX_BYTES, r.body);
			if (raw.status !== 200) throw new Error(explainStatus(raw.status));
			json = parseJson(decode(raw.bytes, raw.headers.get("content-type") ?? ""));
		}
		const list = json === undefined ? undefined : records(json, r.path);
		if (!list) throw new Changed("The data is no longer where it was.");
		return list.map(flatten);
	}

	/** Gets a remembered source's records, following its pages. When the site has changed, looks for the data again once. */
	async getData(id: string, opts: { set?: Record<string, string | number | boolean>; pages?: number } = {}): Promise<{ recipe: Recipe; rows: Row[]; pagesRead: number; more: boolean; repaired: boolean }> {
		const saved = await this.store.getRecipe(id);
		if (!saved) throw new Error(`No data source with id ${id}. Use find_data on the page first.`);
		const call = this.newCall();
		let recipe = saved;
		let repaired = false;
		let rows: Row[];
		const { set = {}, pages = 1 } = opts;
		if (recipe.kind === "embedded" && Object.keys(set).length) throw new Error("This data comes inside the page, so it has no settings to change.");
		let current = withSettings(recipe, set);
		try {
			rows = await this.readRecipe(call, current);
		} catch (err) {
			// A refusal is an answer. Only data that moved is worth looking for again.
			if (!(err instanceof Changed) && !/does not exist|error 400/.test(String(err))) throw err;
			const again = (await this.findData(recipe.page, true)).found.filter((f) => f.reusable).map((f) => f.recipe);
			const overlap = (r: Recipe) => r.fields.filter((f) => saved.fields.includes(f)).length / Math.max(saved.fields.length, 1);
			const match = again.sort((a, b) => overlap(b) - overlap(a))[0];
			if (!match || overlap(match) < 0.5) throw new Error(`The site changed and this data could not be found again on ${saved.page}. Read the page with scrape instead.`);
			recipe = match;
			repaired = true;
			current = withSettings(recipe, set);
			rows = await this.readRecipe(call, current);
		}
		const next = pager(current);
		const seen = new Set(rows.map((r) => JSON.stringify(r)));
		let pagesRead = 1;
		let last = rows.length;
		let value = next?.value ?? 0;
		while (next && last && pagesRead < pages) {
			value += next.byRows ? last : 1;
			const got = await this.readRecipe(call, withSettings(current, { [next.name]: value }));
			pagesRead++;
			const fresh = got.filter((r) => !seen.has(JSON.stringify(r)));
			for (const r of fresh) seen.add(JSON.stringify(r));
			rows.push(...fresh);
			// Repeats mean the site ignores the page setting, or has run out.
			last = fresh.length ? got.length : 0;
		}
		return { recipe, rows, pagesRead, more: !!next && last > 0, repaired };
	}

	async saveRows(name: string, rows: Row[], fields: string[], format: "csv" | "json"): Promise<string> {
		if (!this.platform.saveFiles) throw new Error("Saving files is not available.");
		const text = format === "csv" ? `\uFEFF${toCsv([fields, ...rows.map((r) => fields.map((f) => (typeof r[f] === "number" ? (r[f] as number) : String(r[f] ?? "").slice(0, 32_000))))])}` : JSON.stringify(rows.map((r) => Object.fromEntries(fields.filter((f) => f in r).map((f) => [f, r[f]]))), null, 2);
		return this.platform.saveFiles("data", [{ name: `${name}.${format}`, text }]);
	}

	// ---- screenshots and exports -------------------------------------------------------------

	async screenshot(input: string, size: { width: number; height: number }) {
		if (!this.platform.screenshot) throw new Error("No browser is available. Install Chrome or Edge to take screenshots.");
		const url = assertPublicUrl(normalizeUrl(input)).href;
		// Fetching first applies the address checks, robots.txt and the site's own refusals to the final page.
		const raw = await this.get(this.newCall(), url, { accept: "text/html,*/*;q=0.5" });
		if (raw.status !== 200) throw new Error(explainStatus(raw.status));
		return { url: raw.url, ...(await this.platform.screenshot(raw.url, size)) };
	}

	async exportSaved(opts: { site?: string; path?: string; format: "csv" | "json" | "markdown"; limit: number }) {
		if (!this.platform.saveFiles) throw new Error("Saving files is not available.");
		const pages = (await this.store.list(opts.site, opts.limit)).filter((p) => !opts.path || pathMatches(p.url, [opts.path]));
		if (!pages.length) throw new Error("No saved pages match. Read or crawl some first.");
		const checked = (p: Page) => new Date(p.checkedAt).toISOString();
		const name = opts.site?.replace(/[^\w.-]+/g, "-") || "saved-pages";
		let files: { name: string; text: string }[];
		if (opts.format === "csv") {
			// Excel cuts a cell at 32,767 characters and needs the mark at the start to read accents.
			files = [{ name: `${name}.csv`, text: `\uFEFF${toCsv([["url", "title", "description", "checked", "text"], ...pages.map((p) => [p.url, p.title, p.description, checked(p), p.markdown.slice(0, 32_000)])])}` }];
		} else if (opts.format === "json") {
			files = [{ name: `${name}.json`, text: JSON.stringify(pages.map((p) => ({ url: p.url, title: p.title, description: p.description, checked: checked(p), markdown: p.markdown, links: p.links, structuredData: p.structured })), null, 2) }];
		} else {
			const used = new Set<string>();
			files = pages.map((p) => ({ name: `${fileName(p.url, used)}.md`, text: `# ${p.title}\n\nSource: ${p.url}\nChecked: ${checked(p)}\n\n${p.markdown}\n` }));
		}
		return { count: pages.length, where: await this.platform.saveFiles(name, files), files: files.length };
	}

	async saveTable(name: string, table: Table): Promise<string> {
		if (!this.platform.saveFiles) throw new Error("Saving files is not available.");
		return this.platform.saveFiles("tables", [{ name: `${name}.csv`, text: `\uFEFF${toCsv([table.columns, ...table.rows])}` }]);
	}

	// ---- changes -------------------------------------------------------------------------------

	async changes(input: string) {
		const url = assertPublicUrl(normalizeUrl(input)).href;
		const saved = (await this.store.getPages([url])).get(url);
		const now = await this.scrape(url, { maxAgeHours: 0, render: saved?.rendered ? "always" : "auto" });
		return { first: !saved, comparedWith: saved?.checkedAt, page: now.page, source: now.source, ...(now.before ? diff(now.before.markdown, now.page.markdown) : { added: [], removed: [] }) };
	}
}

const onSite = (host: string, site: string) => {
	const s = site.trim().toLowerCase().replace(/^(\*\.|www\.)/, "");
	return !!s && (host === s || host.endsWith(`.${s}`));
};

/** A readable file name for a page, unique within one export. */
export function fileName(url: string, used: Set<string>): string {
	const { hostname, pathname, search } = new URL(url);
	const base = `${hostname}${pathname}${search}`.replace(/[^a-z0-9.]+/gi, "-").replace(/^[-.]+|[-.]+$/g, "").slice(0, 120);
	let name = base;
	for (let i = 2; used.has(name.toLowerCase()); i++) name = `${base}-${i}`;
	used.add(name.toLowerCase());
	return name;
}

/** Has the page changed since the saved copy? Also carries the history forward. */
function compare(page: Page, saved: Page | undefined, now: number): { source: Source; before?: Scraped["before"] } {
	if (!saved) return { source: "new" };
	const same = saved.hash === page.hash;
	page.changedAt = same ? saved.changedAt : now;
	page.previous = same ? saved.previous : saved.markdown;
	return same ? { source: "unchanged since last visit" } : { source: "changed since last visit", before: { markdown: saved.markdown, checkedAt: saved.checkedAt } };
}

/** Paragraph-level difference: which blocks appeared, which went away. */
export function diff(before: string, after: string): { added: string[]; removed: string[] } {
	const blocks = (md: string) => md.split(/\n+/).map((b) => b.trim()).filter(Boolean);
	const count = new Map<string, number>();
	for (const b of blocks(before)) count.set(b, (count.get(b) ?? 0) + 1);
	const added: string[] = [];
	for (const b of blocks(after)) {
		const n = count.get(b) ?? 0;
		if (n) count.set(b, n - 1);
		else added.push(b);
	}
	const removed: string[] = [];
	for (const b of blocks(before)) {
		const n = count.get(b) ?? 0;
		if (n) {
			removed.push(b);
			count.set(b, n - 1);
		}
	}
	return { added, removed };
}

const isRedirect = (raw: Raw) => [301, 302, 303, 307, 308].includes(raw.status) && raw.headers.has("location");

function explainStatus(status: number): string {
	if (status === 404 || status === 410) return `The page does not exist (error ${status}).`;
	if (status === 401 || status === 402) return `The page needs a sign-in or payment (error ${status}).`;
	if (status === 403) return "The site refuses automated readers (error 403).";
	if (status === 429) return "The site says it is getting too many requests (error 429). Try again later.";
	return `The site answered with error ${status}.`;
}

function looksBlocked(title: string, markdown: string): boolean {
	return markdown.length < 1500 && /^(just a moment|attention required|access denied|are you a robot|verify you are human|security check|client challenge|pardon our interruption)/i.test(title);
}

async function readBody(res: Response, maxBytes = MAX_BYTES): Promise<Uint8Array> {
	if (!res.body) return new Uint8Array();
	const reader = res.body.getReader();
	const chunks: Uint8Array[] = [];
	let size = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		size += value.length;
		if (size > maxBytes) {
			await reader.cancel();
			throw new Error(`the page is larger than ${maxBytes / 1_000_000} MB.`);
		}
		chunks.push(value);
	}
	const out = new Uint8Array(size);
	let at = 0;
	for (const c of chunks) {
		out.set(c, at);
		at += c.length;
	}
	return out;
}

function decode(bytes: Uint8Array, contentType: string): string {
	let charset = /charset=["']?([\w-]+)/i.exec(contentType)?.[1];
	charset ??= /<meta[^>]+charset=["']?([\w-]+)/i.exec(new TextDecoder("latin1").decode(bytes.subarray(0, 2048)))?.[1];
	try {
		return new TextDecoder(charset ?? "utf-8").decode(bytes);
	} catch {
		return new TextDecoder().decode(bytes);
	}
}

/** Sitemaps are often served as .gz files. Unpacked size is capped too. */
async function gunzip(bytes: Uint8Array): Promise<string> {
	if (bytes[0] !== 0x1f || bytes[1] !== 0x8b) return new TextDecoder().decode(bytes);
	const stream = new Blob([bytes as Uint8Array<ArrayBuffer>]).stream().pipeThrough(new DecompressionStream("gzip"));
	return new TextDecoder().decode(await readBody(new Response(stream as ReadableStream)));
}

async function sha256(s: string): Promise<string> {
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
	return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function pool<T, R>(items: T[], size: number, fn: (item: T) => Promise<R>): Promise<R[]> {
	const out: R[] = new Array(items.length);
	let next = 0;
	await Promise.all(Array.from({ length: Math.min(size, items.length) }, async () => {
		while (next < items.length) {
			const i = next++;
			out[i] = await fn(items[i]);
		}
	}));
	return out;
}
