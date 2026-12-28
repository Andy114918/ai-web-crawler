/**
 * Sites that turn crawlers away but publish a free API for programs. Using it is what they ask for,
 * and it gives cleaner data than the page would.
 */

import { extract } from "./html";

export interface OfficialPage {
	/** Shown to the reader, so it's clear where the text came from. */
	via: string;
	title: string;
	description: string;
	markdown: string;
	links: string[];
}
export type ApiGet = (url: string, accept?: string) => Promise<string>;

const day = (seconds: number) => new Date(seconds * 1000).toISOString().slice(0, 10);

function entities(s: string): string {
	return extract(`<main><p>${s}</p></main>`, "https://example.com/").markdown;
}

// ---- Stack Overflow and Stack Exchange -------------------------------------------------------

function stackSite(host: string): string | undefined {
	const h = host.replace(/^www\./, "");
	const own = /^(stackoverflow|serverfault|superuser|askubuntu|stackapps)\.com$/.exec(h);
	if (own) return own[1];
	if (h === "mathoverflow.net") return h;
	return /^((?:[\w-]+\.)?[\w-]+)\.stackexchange\.com$/.exec(h)?.[1];
}

interface StackPost { body: string; score: number; creation_date: number; is_accepted?: boolean; owner?: { display_name?: string } }
interface StackQuestion extends StackPost { title: string; tags: string[]; answer_count: number; link: string }

async function stack(site: string, id: string, get: ApiGet): Promise<OfficialPage> {
	const api = `https://api.stackexchange.com/2.3/questions/${id}`;
	const question = (JSON.parse(await get(`${api}?site=${site}&filter=withbody`)) as { items: StackQuestion[] }).items[0];
	if (!question) throw new Error("This question does not exist.");
	const answers = question.answer_count
		? (JSON.parse(await get(`${api}/answers?site=${site}&filter=withbody&sort=votes&order=desc&pagesize=15`)) as { items: StackPost[] }).items
		: [];
	const links = new Set<string>();
	const post = (p: StackPost) => {
		const r = extract(`<main>${p.body}</main>`, question.link);
		r.links.forEach((l) => links.add(l));
		return r.markdown;
	};
	const by = (p: StackPost) => `${p.score} votes · ${p.owner?.display_name ? entities(p.owner.display_name) : "unknown"} · ${day(p.creation_date)}`;
	const title = entities(question.title);
	return {
		via: "the Stack Exchange API",
		title,
		description: `Tags: ${question.tags.join(", ")}`,
		markdown: [
			`# ${title}`, by(question), post(question),
			`## ${question.answer_count} answers${question.answer_count > answers.length ? ` (top ${answers.length} shown)` : ""}`,
			// The accepted answer first, then by votes.
			...answers.sort((a, b) => Number(b.is_accepted ?? false) - Number(a.is_accepted ?? false) || b.score - a.score)
				.map((a) => `### Answer${a.is_accepted ? " (accepted)" : ""}\n\n${by(a)}\n\n${post(a)}`),
		].join("\n\n"),
		links: [...links],
	};
}

// ---- npm -------------------------------------------------------------------------------------

async function npm(name: string, get: ApiGet): Promise<OfficialPage> {
	const p = JSON.parse(await get(`https://registry.npmjs.org/${name.replace("/", "%2F")}`)) as {
		name: string; description?: string; readme?: string; homepage?: string; license?: unknown; "dist-tags"?: Record<string, string>;
		time?: Record<string, string>; repository?: { url?: string }; versions?: Record<string, { dependencies?: Record<string, string>; engines?: Record<string, string>; deprecated?: string }>;
	};
	const latest = p["dist-tags"]?.latest ?? "";
	const v = p.versions?.[latest];
	const repo = p.repository?.url?.replace(/^git\+/, "").replace(/\.git$/, "").replace(/^git:\/\//, "https://");
	let readme = p.readme?.trim() ?? "";
	if (!readme || /^ERROR: No README/i.test(readme)) {
		// The registry doesn't always carry it; the repository does.
		const at = /github\.com[/:]([\w-]+)\/([\w.-]+)/.exec(repo ?? "");
		readme = at ? await githubReadme(at[1], at[2], "HEAD", get).then((x) => x.markdown).catch(() => "") : "";
	}
	const facts: [string, string | undefined][] = [
		["Latest version", latest && `${latest}${p.time?.[latest] ? ` (${p.time[latest].slice(0, 10)})` : ""}`],
		["Deprecated", typeof v?.deprecated === "string" ? v.deprecated : undefined],
		["License", typeof p.license === "string" ? p.license : undefined],
		["Node.js", v?.engines?.node],
		["Dependencies", v && (Object.entries(v.dependencies ?? {}).map(([k, r]) => `${k} ${r}`).join(", ") || "none")],
		["Repository", repo],
		["Homepage", p.homepage],
	];
	return {
		via: "the npm registry",
		title: `${p.name} - npm`,
		description: p.description ?? "",
		markdown: [`# ${p.name}`, p.description, facts.filter(([, x]) => x).map(([k, x]) => `- ${k}: ${x}`).join("\n"), readme && `## README\n\n${readme}`].filter(Boolean).join("\n\n"),
		links: [repo, p.homepage].filter((l): l is string => !!l && /^https?:/.test(l)),
	};
}

// ---- GitHub repositories ---------------------------------------------------------------------

async function githubReadme(owner: string, repo: string, branch: string, get: ApiGet) {
	const body = await get(`https://api.github.com/repos/${owner}/${repo}/readme`, "application/vnd.github.html");
	return extract(`<main>${body}</main>`, `https://github.com/${owner}/${repo}/blob/${branch}/`);
}

async function github(owner: string, repo: string, get: ApiGet): Promise<OfficialPage> {
	const api = `https://api.github.com/repos/${owner}/${repo}`;
	const r = JSON.parse(await get(api)) as {
		full_name: string; description: string | null; stargazers_count: number; forks_count: number; open_issues_count: number; language: string | null; topics?: string[];
		license: { spdx_id: string } | null; pushed_at: string; homepage: string | null; archived: boolean; default_branch: string; html_url: string;
	};
	const text = await githubReadme(owner, repo, r.default_branch, get).catch(() => undefined);
	const facts = [
		`${r.stargazers_count.toLocaleString("en-US")} stars, ${r.forks_count.toLocaleString("en-US")} forks, ${r.open_issues_count.toLocaleString("en-US")} open issues and pull requests`,
		r.language && `Main language: ${r.language}`, r.license && `License: ${r.license.spdx_id}`, `Last push: ${r.pushed_at.slice(0, 10)}`,
		r.homepage && `Homepage: ${r.homepage}`, r.topics?.length && `Topics: ${r.topics.join(", ")}`, r.archived && "Archived: no longer maintained",
	];
	return {
		via: "the GitHub API",
		title: r.full_name,
		description: r.description ?? "",
		markdown: [`# ${r.full_name}`, r.description, facts.filter(Boolean).map((f) => `- ${f}`).join("\n"), text ? `## README\n\n${text.markdown}` : "(no README)"].filter(Boolean).join("\n\n"),
		links: text ? text.links : [],
	};
}

// ---- Hacker News -----------------------------------------------------------------------------

interface HnItem { id: number; type: string; author: string | null; title?: string | null; url?: string | null; text?: string | null; points?: number | null; created_at_i: number; children: HnItem[] }

async function hackerNews(id: string, get: ApiGet): Promise<OfficialPage> {
	const item = JSON.parse(await get(`https://hn.algolia.com/api/v1/items/${id}`)) as HnItem;
	const links = new Set<string>(item.url ? [item.url] : []);
	const body = (x: HnItem) => {
		const r = extract(`<main>${x.text ?? ""}</main>`, "https://news.ycombinator.com/");
		r.links.forEach((l) => links.add(l));
		return r.markdown;
	};
	const out: string[] = [];
	let shown = 0;
	const walk = (x: HnItem, depth: number) => {
		if (x.text && shown < 400) {
			shown++;
			const indent = "> ".repeat(Math.min(depth, 6));
			out.push(`**${x.author ?? "deleted"}** · ${day(x.created_at_i)}\n\n${body(x)}`.split("\n").map((l) => (indent + l).trimEnd()).join("\n"));
		}
		for (const c of x.children) walk(c, depth + 1);
	};
	item.children.forEach((c) => walk(c, 0));
	const title = item.title ?? `Comment by ${item.author ?? "deleted"}`;
	return {
		via: "the Hacker News API",
		title,
		description: "",
		markdown: [`# ${title}`, [item.points != null && `${item.points} points`, item.author, day(item.created_at_i), item.url].filter(Boolean).join(" · "), body(item), "## Comments", ...(out.length ? out : ["(none)"])].filter(Boolean).join("\n\n"),
		links: [...links],
	};
}

/** Top-level GitHub paths that are not a user or organization. */
const GITHUB_PAGES = new Set(["about", "apps", "collections", "customer-stories", "enterprise", "events", "explore", "features", "login", "marketplace", "orgs", "pricing", "search", "security", "settings", "signup", "site", "solutions", "sponsors", "topics", "trending", "users"]);

/** How to read this address through its site's own API, or undefined when there isn't one. */
export function officialSource(href: string): ((get: ApiGet) => Promise<OfficialPage>) | undefined {
	const { hostname, pathname, searchParams } = new URL(href);
	if (hostname === "news.ycombinator.com") {
		const id = pathname === "/item" ? /^\d+$/.exec(searchParams.get("id") ?? "")?.[0] : undefined;
		return id ? (get) => hackerNews(id, get) : undefined;
	}
	const site = stackSite(hostname);
	if (site) {
		const id = /^\/(?:questions|q)\/(\d+)/.exec(pathname)?.[1];
		return id ? (get) => stack(site, id, get) : undefined;
	}
	if (hostname === "www.npmjs.com" || hostname === "npmjs.com") {
		const name = /^\/package\/((?:@[\w.~-]+\/)?[\w.~-]+)\/?$/.exec(pathname)?.[1];
		return name ? (get) => npm(name, get) : undefined;
	}
	if (hostname === "github.com" || hostname === "www.github.com") {
		const repo = /^\/([\w-]+)\/([\w.-]+)\/?$/.exec(pathname);
		return repo && !GITHUB_PAGES.has(repo[1].toLowerCase()) ? (get) => github(repo[1], repo[2].replace(/\.git$/, ""), get) : undefined;
	}
	return undefined;
}

/** Job boards with a documented public API: the address to ask, and where its records are. */
export function officialData(href: string): { name: string; url: string; path: string[] } | undefined {
	const { hostname, pathname, searchParams } = new URL(href);
	const org = /^\/([\w.%-]+)/.exec(pathname)?.[1];
	const eu = hostname.includes(".eu.") ? ".eu" : "";
	switch (hostname.replace(".eu.", ".")) {
		case "jobs.ashbyhq.com":
			return org ? { name: "Ashby's job posting API", url: `https://api.ashbyhq.com/posting-api/job-board/${org}?includeCompensation=true`, path: ["jobs"] } : undefined;
		case "boards.greenhouse.io":
		case "job-boards.greenhouse.io": {
			const board = org === "embed" ? searchParams.get("for") : org;
			return board && /^[\w-]+$/.test(board) ? { name: "Greenhouse's job board API", url: `https://boards-api.greenhouse.io/v1/boards/${board}/jobs`, path: ["jobs"] } : undefined;
		}
		case "jobs.lever.co":
			return org ? { name: "Lever's postings API", url: `https://api${eu}.lever.co/v0/postings/${org}?mode=json`, path: [] } : undefined;
	}
	return undefined;
}
