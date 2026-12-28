/** Saved pages and their search index, in SQLite. */

import type { Recipe } from "./data";

export type Param = string | number | null;
export interface Statement {
	sql: string;
	params?: Param[];
}
export interface Db {
	all<T>(sql: string, params?: Param[]): Promise<T[]>;
	batch(statements: Statement[]): Promise<void>;
}

export interface Page {
	url: string;
	title: string;
	description: string;
	markdown: string;
	links: string[];
	structured: unknown[];
	hash: string;
	etag: string;
	lastModified: string;
	rendered: boolean;
	nofollow: boolean;
	/** When the page was last confirmed to say this. */
	checkedAt: number;
	/** When its content last changed, and what it said before that. */
	changedAt: number | null;
	previous: string | null;
}

export interface CrawlState {
	start: string;
	options: CrawlOptions;
	queue: [url: string, depth: number][];
	seen: string[];
	done: number;
	sitemapRead?: boolean;
}

export interface CrawlOptions {
	maxPages: number;
	maxDepth: number;
	include: string[];
	exclude: string[];
	includeSubdomains: boolean;
	maxAgeHours: number;
	/** After the links run out, also read pages listed in the sitemap. */
	sitemap?: boolean;
}

interface Row {
	url: string; title: string; description: string; markdown: string; links: string; structured: string; hash: string; etag: string;
	last_modified: string; rendered: number; nofollow: number; checked_at: number; changed_at: number | null; previous: string | null;
}

const SCHEMA = [
	`CREATE TABLE IF NOT EXISTS recipes (id TEXT PRIMARY KEY, page TEXT NOT NULL, host TEXT NOT NULL, recipe TEXT NOT NULL, saved_at INTEGER NOT NULL)`,
	`CREATE TABLE IF NOT EXISTS pages (id INTEGER PRIMARY KEY, url TEXT NOT NULL UNIQUE, host TEXT NOT NULL, title TEXT NOT NULL, description TEXT NOT NULL,
		markdown TEXT NOT NULL, links TEXT NOT NULL, structured TEXT NOT NULL, hash TEXT NOT NULL, etag TEXT NOT NULL, last_modified TEXT NOT NULL,
		rendered INTEGER NOT NULL, nofollow INTEGER NOT NULL, checked_at INTEGER NOT NULL, changed_at INTEGER, previous TEXT)`,
	`CREATE TABLE IF NOT EXISTS robots (origin TEXT PRIMARY KEY, status INTEGER NOT NULL, body TEXT NOT NULL, checked_at INTEGER NOT NULL)`,
	`CREATE TABLE IF NOT EXISTS crawls (id TEXT PRIMARY KEY, state TEXT NOT NULL, updated_at INTEGER NOT NULL)`,
	`CREATE VIRTUAL TABLE IF NOT EXISTS pages_fts USING fts5(title, markdown, content='pages', content_rowid='id')`,
	`CREATE TRIGGER IF NOT EXISTS pages_ai AFTER INSERT ON pages BEGIN INSERT INTO pages_fts(rowid, title, markdown) VALUES (new.id, new.title, new.markdown); END`,
	`CREATE TRIGGER IF NOT EXISTS pages_ad AFTER DELETE ON pages BEGIN INSERT INTO pages_fts(pages_fts, rowid, title, markdown) VALUES ('delete', old.id, old.title, old.markdown); END`,
	`CREATE TRIGGER IF NOT EXISTS pages_au AFTER UPDATE OF title, markdown ON pages BEGIN
		INSERT INTO pages_fts(pages_fts, rowid, title, markdown) VALUES ('delete', old.id, old.title, old.markdown);
		INSERT INTO pages_fts(rowid, title, markdown) VALUES (new.id, new.title, new.markdown); END`,
	// Last, so its presence means the rest is there.
	`CREATE TABLE IF NOT EXISTS schema_v2 (ok INTEGER)`,
];

const DAY = 86_400_000;

const siteParams = (site: string) => [site, `%.${site.replace(/[\\%_]/g, "\\$&")}`];

const toPage = (r: Row): Page => ({
	url: r.url, title: r.title, description: r.description, markdown: r.markdown, links: JSON.parse(r.links), structured: JSON.parse(r.structured),
	hash: r.hash, etag: r.etag, lastModified: r.last_modified, rendered: !!r.rendered, nofollow: !!r.nofollow,
	checkedAt: r.checked_at, changedAt: r.changed_at, previous: r.previous,
});

export class Store {
	private ready?: Promise<void>;
	constructor(private db: Db) {}

	private init(): Promise<void> {
		this.ready ??= (async () => {
			const found = await this.db.all("SELECT name FROM sqlite_master WHERE name = 'schema_v2'");
			if (!found.length) await this.db.batch(SCHEMA.map((sql) => ({ sql })));
		})().catch((err) => {
			this.ready = undefined;
			throw err;
		});
		return this.ready;
	}

	async getPages(urls: string[]): Promise<Map<string, Page>> {
		await this.init();
		const out = new Map<string, Page>();
		for (let i = 0; i < urls.length; i += 50) {
			const part = urls.slice(i, i + 50);
			const rows = await this.db.all<Row>(`SELECT * FROM pages WHERE url IN (${part.map(() => "?").join(",")})`, part);
			for (const r of rows) out.set(r.url, toPage(r));
		}
		return out;
	}

	/** Saved pages, newest first. */
	async list(site: string | undefined, limit: number): Promise<Page[]> {
		await this.init();
		const where = site ? "WHERE host = ? OR host LIKE ? ESCAPE '\\'" : "";
		return (await this.db.all<Row>(`SELECT * FROM pages ${where} ORDER BY checked_at DESC, id LIMIT ?`, [...(site ? siteParams(site) : []), limit])).map(toPage);
	}

	async savePages(pages: Page[]): Promise<void> {
		await this.init();
		if (!pages.length) return;
		await this.db.batch(pages.map((p) => ({
			sql: `INSERT INTO pages (url, host, title, description, markdown, links, structured, hash, etag, last_modified, rendered, nofollow, checked_at, changed_at, previous)
				VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
				ON CONFLICT(url) DO UPDATE SET title=excluded.title, description=excluded.description, markdown=excluded.markdown, links=excluded.links,
				structured=excluded.structured, hash=excluded.hash, etag=excluded.etag, last_modified=excluded.last_modified, rendered=excluded.rendered,
				nofollow=excluded.nofollow, checked_at=excluded.checked_at, changed_at=excluded.changed_at, previous=excluded.previous`,
			params: [p.url, new URL(p.url).hostname, p.title, p.description, p.markdown, JSON.stringify(p.links), JSON.stringify(p.structured), p.hash, p.etag,
				p.lastModified, p.rendered ? 1 : 0, p.nofollow ? 1 : 0, p.checkedAt, p.changedAt, p.previous],
		})));
	}

	/** Same content as before: only move the date, which leaves the search index alone. */
	async touch(urls: string[], now: number): Promise<void> {
		await this.init();
		if (urls.length) await this.db.batch(urls.map((u) => ({ sql: "UPDATE pages SET checked_at = ? WHERE url = ?", params: [now, u] })));
	}

	async search(query: string, site: string | undefined, limit: number): Promise<{ url: string; title: string; snippet: string; checkedAt: number }[]> {
		await this.init();
		const words = query.match(/[\p{L}\p{N}_]+/gu) ?? [];
		if (!words.length) return [];
		const run = (match: string) =>
			this.db.all<{ url: string; title: string; snippet: string; checkedAt: number }>(
				`SELECT p.url, p.title, snippet(pages_fts, 1, '**', '**', ' … ', 40) AS snippet, p.checked_at AS checkedAt
				 FROM pages_fts JOIN pages p ON p.id = pages_fts.rowid
				 WHERE pages_fts MATCH ? ${site ? "AND (p.host = ? OR p.host LIKE ? ESCAPE '\\')" : ""} ORDER BY bm25(pages_fts, 5.0, 1.0) LIMIT ?`,
				[match, ...(site ? siteParams(site) : []), limit],
			);
		const quoted = words.map((w) => `"${w}"`);
		const all = await run(quoted.join(" "));
		return all.length || words.length === 1 ? all : run(quoted.join(" OR "));
	}

	async getRobots(origin: string, now: number): Promise<{ status: number; body: string } | undefined> {
		await this.init();
		return (await this.db.all<{ status: number; body: string }>("SELECT status, body FROM robots WHERE origin = ? AND checked_at > ?", [origin, now - DAY]))[0];
	}

	async saveRobots(origin: string, status: number, body: string, now: number): Promise<void> {
		await this.init();
		await this.db.batch([{ sql: "INSERT OR REPLACE INTO robots (origin, status, body, checked_at) VALUES (?,?,?,?)", params: [origin, status, body, now] }]);
	}

	async getRecipe(id: string): Promise<Recipe | undefined> {
		await this.init();
		const row = (await this.db.all<{ recipe: string }>("SELECT recipe FROM recipes WHERE id = ?", [id]))[0];
		return row && JSON.parse(row.recipe);
	}

	/** Remembered data sources, for one page or one site or all of them. */
	async recipes(by: { page?: string; site?: string } = {}): Promise<Recipe[]> {
		await this.init();
		const where = by.page ? "WHERE page = ?" : by.site ? "WHERE host = ? OR host LIKE ? ESCAPE '\\'" : "";
		const params = by.page ? [by.page] : by.site ? siteParams(by.site) : [];
		return (await this.db.all<{ recipe: string }>(`SELECT recipe FROM recipes ${where} ORDER BY saved_at DESC, rowid LIMIT 100`, params)).map((r) => JSON.parse(r.recipe));
	}

	/** Replaces what was known about the page. */
	async saveRecipes(page: string, recipes: Recipe[]): Promise<void> {
		await this.init();
		await this.db.batch([
			{ sql: "DELETE FROM recipes WHERE page = ?", params: [page] },
			...recipes.map((r) => ({ sql: "INSERT OR REPLACE INTO recipes (id, page, host, recipe, saved_at) VALUES (?,?,?,?,?)", params: [r.id, page, new URL(page).hostname, JSON.stringify(r), r.savedAt] })),
		]);
	}

	async getCrawl(id: string): Promise<CrawlState | undefined> {
		await this.init();
		const row = (await this.db.all<{ state: string }>("SELECT state FROM crawls WHERE id = ?", [id]))[0];
		return row && JSON.parse(row.state);
	}

	async saveCrawl(id: string, state: CrawlState, now: number): Promise<void> {
		await this.init();
		await this.db.batch([
			{ sql: "INSERT OR REPLACE INTO crawls (id, state, updated_at) VALUES (?,?,?)", params: [id, JSON.stringify(state), now] },
			{ sql: "DELETE FROM crawls WHERE updated_at < ?", params: [now - 7 * DAY] },
		]);
	}
}
