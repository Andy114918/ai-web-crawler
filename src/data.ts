/** Making sense of the JSON behind a page: where the records are, what they contain, and how to ask for more. */

export interface Exchange {
	url: string;
	method: string;
	headers: Record<string, string>;
	body: string;
	response: string;
}

/** How to get one set of records again. */
export interface Recipe {
	id: string;
	/** The page a person would visit. */
	page: string;
	/** "request": ask the data address. "embedded": the data sits in a script tag of the page itself. */
	kind: "request" | "embedded";
	method: "GET" | "POST";
	url: string;
	body: string;
	/** For embedded data, which script tag. */
	script: string;
	/** Keys leading from the top of the JSON to the list of records. */
	path: string[];
	fields: string[];
	count: number;
	savedAt: number;
	/** Whether asking for it directly worked. */
	works: boolean;
	/** The site's documented public API, named here. */
	official?: string;
}

type Json = null | string | number | boolean | Json[] | { [k: string]: Json };
export type Row = Record<string, string | number | boolean>;
const isObject = (x: unknown): x is { [k: string]: Json } => typeof x === "object" && x !== null && !Array.isArray(x);

// ---- what not to keep ------------------------------------------------------------------------

/**
 * Cookies and anti-forgery headers don't count: the browser profile is empty and signed out, so they are only visitor markers,
 * and they are never sent again anyway.
 */
const SECRET_HEADER = /^(?!.*(csrf|xsrf))(authorization|proxy-authorization|.*(token|api-?key|secret|signature|-auth\b).*|auth.*)$/i;
const SECRET_PARAM = /^(key|sig|jwt|auth|sid|code)$|token|api_?-?key|secret|password|session|signature|credential|authorization|hmac/i;
const TRACKER = /(^|\.)(google-analytics|googletagmanager|doubleclick|googlesyndication|segment|sentry|datadoghq|newrelic|nr-data|hotjar|amplitude|mixpanel|fullstory|optimizely|launchdarkly|onetrust|cookielaw|facebook|clarity|bugsnag|intercom|hubspot|branch|braze|adsrvr|criteo|demdex|omtrdc|quantserve|scorecardresearch|cookiebot|usercentrics|statsig|growthbook|posthog|heap)\.\w+$/i;

export const isTracker = (url: string) => TRACKER.test(new URL(url).hostname);

/** A request that carries a key or a session is the site's own business: its data can be shown, but the request is never saved or repeated. */
export function carriesSecret(x: Pick<Exchange, "url" | "headers" | "body">): boolean {
	if (Object.keys(x.headers).some((h) => SECRET_HEADER.test(h))) return true;
	const url = new URL(x.url);
	if (url.username || url.password || [...url.searchParams.keys()].some((k) => SECRET_PARAM.test(k))) return true;
	const search = (v: unknown, depth: number): boolean =>
		depth < 6 && typeof v === "object" && v !== null && Object.entries(v).some(([k, inner]) => (!Array.isArray(v) && SECRET_PARAM.test(k) && !!inner) || search(inner, depth + 1));
	try {
		return x.body ? search(JSON.parse(x.body), 0) : false;
	} catch {
		// Not JSON, so it can't be checked.
		return true;
	}
}

// ---- finding the records ---------------------------------------------------------------------

export function parseJson(text: string): Json | undefined {
	// Some APIs put a guard such as )]}' in front.
	const body = text.replace(/^\uFEFF/, "").replace(/^\)\]\}',?\s*/, "").trim();
	if (!/^[[{]/.test(body)) return undefined;
	try {
		return JSON.parse(body) as Json;
	} catch {
		return undefined;
	}
}

type Item = { [k: string]: Json };

/** The records at a path. "*" goes into every element of a list, so jobs grouped by team come back as one list. */
export function records(json: Json, path: string[]): Item[] | undefined {
	let xs: Json[] = [json];
	for (const key of path) xs = key === "*" ? xs.flatMap((x) => (Array.isArray(x) ? x : [])) : xs.flatMap((x) => (isObject(x) && Object.hasOwn(x, key) ? [x[key]] : []));
	const lists = xs.filter(Array.isArray) as Json[][];
	return lists.length ? lists.flat().filter(isObject) : undefined;
}

/** Every list of objects in the document, including lists inside other records. */
export function findLists(json: Json): { path: string[]; items: Item[] }[] {
	const out: { path: string[]; items: Item[] }[] = [];
	let budget = 3000;
	/** `xs` are the values found at one path, seen together. */
	const walk = (xs: Json[], path: string[]) => {
		if (path.length > 12 || --budget < 0) return;
		const merged = (xs.filter(Array.isArray) as Json[][]).flat();
		if (merged.length) {
			const items = merged.filter(isObject);
			if (items.length * 2 > merged.length) out.push({ path, items });
			walk(merged, [...path, "*"]);
		}
		const objects = xs.filter(isObject);
		const keys = new Set(objects.slice(0, 5).flatMap((o) => Object.keys(o).slice(0, 200)));
		for (const k of keys) {
			const inner = objects.flatMap((o) => (typeof o[k] === "object" && o[k] !== null ? [o[k]] : []));
			if (inner.length) walk(inner, [...path, k]);
		}
	};
	walk([json], []);
	return out;
}

const NAME_KEYS = ["name", "title", "label", "displayName", "text", "value", "id"];
const plain = (s: string) => (/<[a-z/!][^>]*>/i.test(s) ? s.replace(/<(script|style)[\s\S]*?<\/\1>/gi, "").replace(/<[^>]+>/g, " ") : s).replace(/\s+/g, " ").trim();

/** One record as a flat row: nested objects become "location.name". */
export function flatten(record: { [k: string]: Json }): Row {
	const row: Row = {};
	const put = (key: string, v: Json, depth: number) => {
		if (v === null || v === "") return;
		if (typeof v === "string") {
			const s = plain(v);
			if (s) row[key] = s;
		} else if (typeof v !== "object") row[key] = v;
		else if (Array.isArray(v)) {
			const parts = v.map((x) => (isObject(x) ? (NAME_KEYS.map((k) => x[k]).find((y) => typeof y === "string" || typeof y === "number") ?? "") : typeof x === "object" ? "" : x)).filter((x) => x !== "" && x !== null);
			if (parts.length) row[key] = parts.map((p) => plain(String(p))).join("; ");
			else if (v.length) row[key] = `(${v.length} items)`;
		} else if (depth < 3) for (const [k, inner] of Object.entries(v)) put(`${key}.${k}`, inner, depth + 1);
	};
	for (const [k, v] of Object.entries(record)) put(k, v, 0);
	return row;
}

/** Column names, the most often filled first; ties keep the site's own order. */
export function fieldsOf(rows: Row[]): string[] {
	const count = new Map<string, number>();
	for (const r of rows.slice(0, 200)) for (const k of Object.keys(r)) count.set(k, (count.get(k) ?? 0) + 1);
	return [...count].sort((a, b) => b[1] - a[1]).map(([k]) => k);
}

/** How likely these are the records a visitor came for: their text is on the page, and there are many of them. */
export function score(rows: Row[], fields: string[], path: string[], pageText: string): number {
	const sample = rows.slice(0, 8);
	const seen = sample.filter((r) => Object.values(r).some((v) => typeof v === "string" && v.length > 5 && v.length < 200 && /[\p{L}]{3}/u.test(v) && pageText.includes(v.toLowerCase())));
	return (seen.length / sample.length) * 1000 + Math.min(rows.length, 100) * 3 + Math.min(fields.length, 20) * 15 - path.filter((k) => k === "*").length * 100;
}

// ---- asking for other pages ------------------------------------------------------------------

const PAGE = /^(page|p|pg|pagenumber|page_number|pageindex|page_index|currentpage|current_page|pageno)$/i;
const OFFSET = /^(offset|start|skip|from|startindex|start_index|first_result|jobrecordslimit_start)$/i;

/** All the simple settings of a request: query parameters, or the fields of a JSON body by dotted name. */
export function settings(r: Pick<Recipe, "url" | "body" | "kind">): Record<string, string | number | boolean> {
	if (r.kind === "embedded") return {};
	const out: Record<string, string | number | boolean> = Object.fromEntries(new URL(r.url).searchParams);
	const walk = (x: Json, prefix: string, depth: number) => {
		if (!isObject(x) || depth > 3) return;
		for (const [k, v] of Object.entries(x)) {
			if (typeof v === "string" ? v.length < 200 : typeof v === "number" || typeof v === "boolean") out[prefix + k] = v as string;
			else walk(v, `${prefix}${k}.`, depth + 1);
		}
	};
	if (r.body) walk(JSON.parse(r.body) as Json, "", 0);
	return out;
}

/** The setting that moves to the next page, if the request has one. */
export function pager(r: Pick<Recipe, "url" | "body" | "kind">): { name: string; value: number; byRows: boolean } | undefined {
	const last = (n: string) => n.split(".").pop()!;
	const all = Object.entries(settings(r)).filter(([, v]) => /^\d+$/.test(String(v)));
	const page = all.find(([n]) => PAGE.test(last(n)));
	const offset = all.find(([n]) => OFFSET.test(last(n)));
	const hit = page ?? offset;
	return hit && { name: hit[0], value: Number(hit[1]), byRows: !page };
}

/** The same request with some settings changed. It can only ever go to the same address. */
export function withSettings<T extends Pick<Recipe, "url" | "body" | "kind">>(r: T, change: Record<string, string | number | boolean>): T {
	const url = new URL(r.url);
	const body = r.body ? (JSON.parse(r.body) as Json) : undefined;
	for (const [name, value] of Object.entries(change)) {
		if (SECRET_PARAM.test(name)) throw new Error(`"${name}" looks like a key or password. Data sources are for public data only.`);
		if (!isObject(body) || url.searchParams.has(name)) {
			url.searchParams.set(name, String(value));
			continue;
		}
		const keys = name.split(".");
		if (keys.some((k) => k === "__proto__" || k === "constructor" || k === "prototype")) throw new Error(`"${name}" is not a setting.`);
		let x: { [k: string]: Json } = body;
		for (const k of keys.slice(0, -1)) x = (isObject(x[k]) ? x[k] : (x[k] = {})) as { [k: string]: Json };
		x[keys.at(-1)!] = value;
	}
	return { ...r, url: url.href, body: body === undefined ? "" : JSON.stringify(body) };
}

/** Two requests for different pages of the same list. */
export function sameSource(a: Pick<Recipe, "url" | "body" | "kind" | "method" | "path">, b: typeof a): boolean {
	if (a.kind !== b.kind || a.method !== b.method || a.path.join() !== b.path.join()) return false;
	const first = (r: typeof a) => {
		const p = pager(r);
		const { url, body } = p ? withSettings(r, { [p.name]: 0 }) : r;
		return url + body;
	};
	return first(a) === first(b);
}

// ---- data inside the page --------------------------------------------------------------------

/** JSON that sites such as Next.js ones ship inside the HTML. */
export function embeddedJson(html: string): { script: string; json: Json }[] {
	const out: { script: string; json: Json }[] = [];
	let n = 0;
	for (const [, attrs, text] of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
		if (!/type\s*=\s*["']?application\/(?:ld\+)?json/i.test(attrs)) continue;
		const script = /\bid\s*=\s*["']?([\w:.-]+)/i.exec(attrs)?.[1] ?? `#${n}`;
		n++;
		const json = parseJson(text);
		if (json !== undefined) out.push({ script, json });
	}
	return out;
}
