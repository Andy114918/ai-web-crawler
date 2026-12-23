import type { Platform } from "../src/crawler";
import { Crawler } from "../src/crawler";
import { openDb } from "../src/node";
import { Store } from "../src/store";

type Route = string | { status?: number; headers?: Record<string, string>; body?: string | Uint8Array } | ((headers: Record<string, string>) => Route);

/** A pretend internet: full URL -> response. Anything missing is a 404. */
export function fakeWeb(routes: Record<string, Route>, extra: Partial<Platform> = {}) {
	const log: string[] = [];
	const clock = { now: Date.parse("2026-12-01T00:00:00Z") };
	const platform: Platform = {
		async fetch(url, init) {
			log.push(url);
			let r = routes[url] ?? { status: 404 };
			if (typeof r === "function") r = r(init.headers);
			if (typeof r === "string") r = { body: r };
			if (typeof r === "function") throw new Error("nested route");
			const status = r.status ?? 200;
			return new Response(status === 304 ? null : ((r.body ?? "") as BodyInit), { status, headers: { "content-type": "text/html; charset=utf-8", ...r.headers } });
		},
		limits: { requests: 100, pagesPerCall: 20, concurrency: 2 },
		now: () => clock.now,
		sleep: async (ms) => void (clock.now += ms),
		...extra,
	};
	const crawler = new Crawler(new Store(openDb(":memory:")), platform);
	return { crawler, log, clock, routes, pages: () => log.filter((u) => !u.endsWith("/robots.txt")) };
}

export const html = (title: string, body: string, head = "") => `<!doctype html><html lang="en"><head><title>${title}</title>${head}</head><body>${body}</body></html>`;
export const filler = "<p>This paragraph is here so that the page has a realistic amount of text in it, the way a real article would, and is not mistaken for an empty shell.</p>".repeat(3);
