/** HTML in, clean Markdown out. One parse, plain tree walks. */

import { parseDocument } from "htmlparser2";
import { normalizeUrl } from "./url";

interface Node {
	type: string;
	name?: string;
	data?: string;
	attribs?: Record<string, string>;
	children?: Node[];
}

export interface Extracted {
	title: string;
	description: string;
	language: string;
	canonical: string;
	markdown: string;
	links: string[];
	structuredData: unknown[];
	/** Almost no text but plenty of script: the page is probably built in the browser. */
	needsBrowser: boolean;
	noindex: boolean;
	nofollow: boolean;
}

const DROP = new Set(["script", "style", "noscript", "template", "svg", "iframe", "object", "canvas", "head", "button", "select", "input", "textarea", "dialog"]);
const CHROME = new Set(["nav", "footer", "aside"]);
const CHROME_ROLES = new Set(["navigation", "banner", "contentinfo", "complementary", "search", "dialog", "alertdialog"]);
const CHROME_NAMES = /(^|[\s_-])(cookie|consent|newsletter|sidebar|breadcrumbs?|share|social|advert|ads|popup|modal|skip-link|site-header|site-footer)([\s_-]|$)/i;
const BLOCK = new Set(["p", "div", "section", "article", "main", "header", "footer", "nav", "aside", "form", "fieldset", "figure", "figcaption", "address", "details", "summary", "dl", "dt", "dd", "body", "html", "center"]);

const text = (n: Node): string => (n.type === "text" ? (n.data ?? "") : (n.children ?? []).map(text).join(""));
const squash = (s: string) => s.replace(/\s+/g, " ").trim();

function hidden(n: Node): boolean {
	const a = n.attribs ?? {};
	return "hidden" in a || a["aria-hidden"] === "true" || /display:\s*none|visibility:\s*hidden/i.test(a.style ?? "");
}

function isChrome(n: Node): boolean {
	const a = n.attribs ?? {};
	return CHROME.has(n.name!) || CHROME_ROLES.has(a.role) || (n.name !== "body" && n.name !== "html" && CHROME_NAMES.test(`${a.class ?? ""} ${a.id ?? ""}`));
}

function safeUrl(href: string | undefined, base: string): string {
	if (!href || /^\s*(javascript|data|mailto|tel|#)/i.test(href)) return "";
	try {
		return normalizeUrl(href, base);
	} catch {
		return "";
	}
}

class Markdown {
	constructor(private base: string, private keepChrome: boolean) {}

	skip(n: Node): boolean {
		if (n.type === "text") return false;
		if (!n.name) return n.type !== "root";
		return DROP.has(n.name) || hidden(n) || (!this.keepChrome && isChrome(n));
	}

	children(n: Node): string {
		return (n.children ?? []).map((c) => this.node(c)).join("");
	}

	inline(n: Node): string {
		return squash(this.children(n));
	}

	node(n: Node): string {
		if (n.type === "text") return (n.data ?? "").replace(/\s+/g, " ");
		if (this.skip(n)) return "";
		const name = n.name!;
		if (/^h[1-6]$/.test(name)) {
			// Drop the little "link to this section" marks documentation sites add.
			const t = this.inline(n).replace(/\s*\[(?:¶|#|§|🔗|permalink[^\]]*|link to this (?:heading|section))\]\([^)]*\)/gi, "").replace(/\s*¶$/, "").trim();
			return t ? `\n\n${"#".repeat(Number(name[1]))} ${t}\n\n` : "";
		}
		switch (name) {
			case "br":
				return "\n";
			case "hr":
				return "\n\n---\n\n";
			case "a": {
				// Inside a link, a picture is just its label: nested ![..](..) is noise to a reader.
				// Whole cards are often one link: keep their parts apart, and headings can't live inside a link.
				const t = squash(tidy(this.children(n).replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1 ")).replace(/^#{1,6} /gm, "").replace(/\n{2,}/g, " – "));
				const href = safeUrl(n.attribs?.href, this.base);
				if (!t) return "";
				const pad = (n.children ?? []).length && /\s$/.test(text(n)) ? " " : "";
				return (href ? `[${t.replace(/[[\]]/g, "")}](${href})` : t) + pad;
			}
			case "strong":
			case "b":
				return this.wrap(n, "**");
			case "em":
			case "i":
				return this.wrap(n, "*");
			case "code":
			case "kbd":
			case "samp": {
				const t = text(n);
				return t.trim() ? `\`${t.trim()}\`` : t;
			}
			case "pre": {
				const lang = /lang(?:uage)?-([\w+#-]+)/.exec(`${n.attribs?.class ?? ""} ${(n.children ?? []).map((c) => c.attribs?.class ?? "").join(" ")}`)?.[1] ?? "";
				return `\n\n\`\`\`${lang}\n${text(n).replace(/^\n+|\s+$/g, "")}\n\`\`\`\n\n`;
			}
			case "img": {
				const alt = squash(n.attribs?.alt ?? "");
				const src = safeUrl(n.attribs?.src, this.base);
				return alt && src ? `![${alt.replace(/[[\]]/g, "")}](${src})` : "";
			}
			case "blockquote":
				return `\n\n${tidy(this.children(n)).split("\n").map((l) => `> ${l}`.trimEnd()).join("\n")}\n\n`;
			case "ul":
			case "ol":
				return this.list(n, name === "ol");
			case "table":
				return this.table(n);
			case "option":
				return "";
		}
		const inner = this.children(n);
		return BLOCK.has(name) || name === "li" ? `\n\n${inner}\n\n` : inner;
	}

	wrap(n: Node, mark: string): string {
		const inner = this.children(n);
		const t = inner.trim();
		if (!t || t.includes("\n") || t.includes(mark)) return inner;
		return `${/^\s/.test(inner) ? " " : ""}${mark}${t}${mark}${/\s$/.test(inner) ? " " : ""}`;
	}

	list(n: Node, ordered: boolean): string {
		let i = Number(n.attribs?.start ?? 1) || 1;
		const items: string[] = [];
		for (const li of n.children ?? []) {
			if (li.name !== "li" || this.skip(li)) continue;
			const body = tidy(this.children(li)).replace(/\n\n+/g, "\n");
			if (!body) continue;
			const mark = ordered ? `${i++}. ` : "- ";
			items.push(mark + body.split("\n").join(`\n${" ".repeat(mark.length)}`));
		}
		return items.length ? `\n\n${items.join("\n")}\n\n` : "";
	}

	table(n: Node): string {
		const rows: string[][] = [];
		let nested = false;
		let headerRows = 1;
		/** Cells from earlier rows that reach down into this one (rowspan), by column. */
		const carried = new Map<number, { text: string; left: number }>();
		const span = (d: Node, name: string, max: number) => Math.min(Math.max(Number.parseInt(d.attribs?.[name] ?? "1", 10) || 1, 1), max);
		const walk = (x: Node) => {
			for (const c of x.children ?? []) {
				if (c.name === "table") nested = true;
				else if (c.name === "tr" && !this.skip(c)) {
					const cells = (c.children ?? []).filter((d) => d.name === "td" || d.name === "th");
					if (cells.some((d) => find(d, (e) => e.name === "table"))) nested = true;
					// "Height" above "m" and "ft": the headings are as many rows deep as the tallest heading cell.
					if (!rows.length && cells.length && cells.every((d) => d.name === "th")) headerRows = Math.min(Math.max(...cells.map((d) => span(d, "rowspan", 5))), 5);
					const row: string[] = [];
					const fill = () => {
						for (let above = carried.get(row.length); above; above = carried.get(row.length)) {
							if (--above.left === 0) carried.delete(row.length);
							row.push(above.text);
						}
					};
					fill();
					for (const d of cells) {
						const t = this.inline(d).replace(/\|/g, "\\|");
						const down = span(d, "rowspan", 1000);
						for (let i = span(d, "colspan", 50); i > 0; i--) {
							if (down > 1) carried.set(row.length, { text: t, left: down - 1 });
							row.push(t);
							fill();
						}
					}
					rows.push(row);
				} else walk(c);
			}
		};
		walk(n);
		if (headerRows > 1 && rows.length > headerRows) {
			const top = rows.splice(0, headerRows);
			rows.unshift(Array.from({ length: Math.max(...top.map((r) => r.length)) }, (_, i) => [...new Set(top.map((r) => r[i] ?? "").filter(Boolean))].join(" ")));
		}
		const width = Math.max(0, ...rows.map((r) => r.length));
		// One column or tables in tables means layout, not data.
		if (nested || width < 2) return `\n\n${this.children(n)}\n\n`;
		const line = (r: string[]) => `| ${Array.from({ length: width }, (_, i) => r[i] ?? "").join(" | ")} |`;
		return `\n\n${[line(rows[0]), `|${" --- |".repeat(width)}`, ...rows.slice(1).map(line)].join("\n")}\n\n`;
	}
}

function find(n: Node, test: (n: Node) => boolean): Node | undefined {
	for (const c of n.children ?? []) {
		if (test(c)) return c;
		const hit = find(c, test);
		if (hit) return hit;
	}
	return undefined;
}

/** Collapse blank lines and stray spaces, leaving fenced code alone. */
function tidy(md: string): string {
	return md
		.split(/(^```[\s\S]*?^```$)/m)
		.map((part, i) => (i % 2 ? part : part.replace(/[ \t]+\n/g, "\n").replace(/\n[ \t]+(?=\S)(?![-\d>])/g, "\n").replace(/ {2,}(?=\S)(?![-\d])/g, " ").replace(/\n{3,}/g, "\n\n").replace(/(\]\([^()\s]*\))(?=!?\[)/g, "$1 ")))
		.join("")
		.trim();
}

/** Absurdly deep pages would overflow the call stack: below this depth, keep only the text. */
const MAX_DEPTH = 200;
function flatten(root: Node) {
	const stack: [Node, number][] = [[root, 0]];
	while (stack.length) {
		const [n, depth] = stack.pop()!;
		if (depth < MAX_DEPTH) {
			for (const c of n.children ?? []) stack.push([c, depth + 1]);
			continue;
		}
		let data = "";
		const rest = [...(n.children ?? [])].reverse();
		while (rest.length) {
			const c = rest.pop()!;
			if (c.type === "text") data += c.data ?? "";
			else if (!c.name || !DROP.has(c.name)) for (let i = (c.children ?? []).length - 1; i >= 0; i--) rest.push(c.children![i]);
		}
		if (n.children) n.children = [{ type: "text", data }];
	}
}

export function extract(html: string, pageUrl: string, onlyMain = true): Extracted {
	const doc = parseDocument(html) as unknown as Node;
	flatten(doc);
	const meta: Record<string, string> = {};
	const links = new Set<string>();
	const structuredData: unknown[] = [];
	let base = pageUrl;
	let docTitle = "";
	let language = "";
	let canonical = "";
	let body: Node | undefined;
	let main: Node | undefined;
	const articles: Node[] = [];
	let scripts = 0;
	const hrefs: string[] = [];

	const visit = (n: Node) => {
		const a = n.attribs ?? {};
		switch (n.name) {
			case "html": language ||= a.lang ?? ""; break;
			case "base": if (a.href) try { base = new URL(a.href, pageUrl).href; } catch {} break;
			case "title": docTitle ||= squash(text(n)); break;
			case "meta": {
				const key = (a.name ?? a.property ?? "").toLowerCase();
				if (key && a.content) meta[key] ??= a.content;
				break;
			}
			case "link": if (/\bcanonical\b/i.test(a.rel ?? "")) canonical ||= a.href ?? ""; break;
			case "body": body ??= n; break;
			case "main": main ??= n; break;
			case "article": articles.push(n); break;
			case "script":
				scripts++;
				if (/ld\+json/i.test(a.type ?? "")) try { structuredData.push(JSON.parse(text(n))); } catch {}
				return;
			case "a": if (a.href && !/\bnofollow\b/i.test(a.rel ?? "")) hrefs.push(a.href); break;
		}
		if (a.role === "main") main ??= n;
		for (const c of n.children ?? []) visit(c);
	};
	visit(doc);
	for (const href of hrefs) {
		const u = safeUrl(href, base);
		if (/^https?:/.test(u)) links.add(u);
	}

	const whole = body ?? doc;
	let markdown = "";
	if (onlyMain) {
		const md = new Markdown(base, false);
		const render = (n: Node) => tidy(md.children(n));
		const main_ = main ?? (articles.length === 1 ? articles[0] : undefined);
		if (main_) markdown = render(main_);
		// A tiny <main> usually means the content lives elsewhere.
		if (markdown.length < 250) {
			const all = render(whole);
			if (all.length > markdown.length * 2) markdown = all;
		}
	}
	// Nothing left after removing menus: better the whole page than an empty one.
	if (!onlyMain || markdown.length < 50) {
		const all = tidy(new Markdown(base, true).children(whole));
		if (all.length > markdown.length) markdown = all;
	}

	const robots = `${meta.robots ?? ""}`.toLowerCase();
	return {
		title: squash(meta["og:title"] ?? "") || docTitle,
		description: squash(meta.description ?? meta["og:description"] ?? ""),
		language,
		canonical: safeUrl(canonical, base),
		markdown,
		links: [...links],
		structuredData,
		needsBrowser: scripts > 0 && markdown.replace(/\]\([^)]*\)/g, "").length < 200,
		noindex: /noindex|none/.test(robots),
		nofollow: /nofollow|none/.test(robots),
	};
}
