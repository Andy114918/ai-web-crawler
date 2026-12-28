/** RSS and Atom feeds, as a readable list of entries. */

import { parseDocument } from "htmlparser2";
import { extract } from "./html";

interface Node { type: string; name?: string; data?: string; attribs?: Record<string, string>; children?: Node[] }

const text = (n?: Node): string => (!n ? "" : n.type === "text" ? (n.data ?? "") : (n.children ?? []).map(text).join("")).trim();
const kids = (n: Node, name: string) => (n.children ?? []).filter((c) => c.name?.toLowerCase() === name);

function find(n: Node, names: string[]): Node | undefined {
	for (const c of n.children ?? []) {
		if (c.name && names.includes(c.name.toLowerCase())) return c;
	}
	return undefined;
}

export function readFeed(xml: string, url: string): { title: string; markdown: string; links: string[] } | undefined {
	if (!/<(rss|feed|rdf:RDF)[\s>]/i.test(xml.slice(0, 3000))) return undefined;
	const doc = parseDocument(xml, { xmlMode: true }) as unknown as Node;
	const root = find(doc, ["rss", "feed", "rdf:rdf"]);
	if (!root) return undefined;
	const channel = find(root, ["channel"]) ?? root;
	const items = [...kids(channel, "item"), ...kids(channel, "entry"), ...(channel === root ? [] : kids(root, "item"))];
	const links: string[] = [];
	const entries = items.slice(0, 200).map((item) => {
		const atom = kids(item, "link").find((l) => l.attribs?.href && (l.attribs.rel ?? "alternate") === "alternate");
		let link = "";
		try {
			link = new URL(atom?.attribs?.href ?? text(find(item, ["link"])), url).href;
			links.push(link);
		} catch {}
		const date = text(find(item, ["pubdate", "published", "updated", "dc:date"]));
		const when = date && !Number.isNaN(Date.parse(date)) ? new Date(date).toISOString().slice(0, 10) : date;
		const summary = extract(`<main>${text(find(item, ["description", "summary", "content", "content:encoded"]))}</main>`, link || url).markdown.replace(/\s+/g, " ").slice(0, 500);
		return `## ${text(find(item, ["title"])) || "(no title)"}\n\n${[when, link].filter(Boolean).join(" · ")}${summary ? `\n\n${summary}` : ""}`;
	});
	const title = text(find(channel, ["title"])) || url;
	return { title, markdown: [`# ${title}`, `${items.length} entries`, ...entries].join("\n\n"), links };
}
