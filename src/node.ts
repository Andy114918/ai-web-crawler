/** What the crawler needs from a computer: storage, network, browser, PDF. */

import { execFile } from "node:child_process";
import { lookup as dnsLookup } from "node:dns";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Agent, type Dispatcher, EnvHttpProxyAgent, fetch as undiciFetch } from "undici";
import { type Platform, type SiteRules, USER_AGENT } from "./crawler";
import { type Capture, capture } from "./browser";
import type { Db, Param, Statement } from "./store";
import { isPrivateIp } from "./url";

// ---- storage ---------------------------------------------------------------------------------

export function openDb(file: string): Db {
	// node:sqlite prints an "experimental" warning on some Node versions; it only confuses people here.
	const emit = process.emitWarning;
	process.emitWarning = ((w: string | Error, ...rest: any[]) => (/SQLite/.test(String(w)) ? undefined : (emit as any).call(process, w, ...rest))) as typeof process.emitWarning;
	const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");
	const db = new DatabaseSync(file);
	// WAL + a wait: several AI apps may have the crawler open at once.
	db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;");
	return {
		all: async <T>(sql: string, params: Param[] = []) => db.prepare(sql).all(...params) as T[],
		batch: async (statements: Statement[]) => {
			db.exec("BEGIN IMMEDIATE");
			try {
				for (const s of statements) db.prepare(s.sql).run(...(s.params ?? []));
				db.exec("COMMIT");
			} catch (err) {
				db.exec("ROLLBACK");
				throw err;
			}
		},
	};
}

// ---- network ---------------------------------------------------------------------------------

/** The address is checked at connect time, so a public name that points at your network is refused too. */
function guardedLookup(host: string, options: any, callback: any) {
	dnsLookup(host, { ...options, all: true as const }, (err: NodeJS.ErrnoException | null, addresses: { address: string; family: number }[]) => {
		if (err) return callback(err.code === "ENOTFOUND" ? new Error(`There is no website at ${host}.`) : err);
		const bad = addresses.find((a) => isPrivateIp(a.address));
		if (bad || !addresses.length) return callback(new Error(`${host} points to a private address, which this crawler does not read.`));
		return options.all ? callback(null, addresses) : callback(null, addresses[0].address, addresses[0].family);
	});
}

function dispatcher(): Dispatcher {
	const env = process.env;
	// Behind a company proxy the proxy does the connecting and resolving.
	if (env.HTTPS_PROXY || env.https_proxy) return new EnvHttpProxyAgent();
	return new Agent({ connect: { lookup: guardedLookup } });
}

// ---- browser ---------------------------------------------------------------------------------

export function findBrowser(): string | undefined {
	const { env, platform } = process;
	if (env.CRAWLER_BROWSER) return env.CRAWLER_BROWSER === "off" ? undefined : env.CRAWLER_BROWSER;
	const candidates =
		platform === "win32"
			? [env.PROGRAMFILES, env["PROGRAMFILES(X86)"], env.LOCALAPPDATA].filter(Boolean).flatMap((d) => [join(d!, "Google/Chrome/Application/chrome.exe"), join(d!, "Microsoft/Edge/Application/msedge.exe")])
			: platform === "darwin"
				? ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge", "/Applications/Chromium.app/Contents/MacOS/Chromium"]
				: ["/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/microsoft-edge"];
	return candidates.find((c) => existsSync(c));
}

const newProfile = () => mkdtemp(join(tmpdir(), "ai-web-crawler-"));
const removeProfile = (dir: string) => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {});

/** Uses the Chrome or Edge already installed, in a throwaway profile: none of your logins are visible to it. */
function browserArgs(profile: string): string[] {
	const local = ["localhost", "*.localhost", "*.local", "*.internal", "*.lan", "127.*", "10.*", "192.168.*", "169.254.*", ...Array.from({ length: 16 }, (_, i) => `172.${16 + i}.*`), "[::1]"];
	return [
		"--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check", "--disable-extensions", "--mute-audio", "--disable-dev-shm-usage",
		`--user-data-dir=${profile}`, `--user-agent=${USER_AGENT}`, `--host-resolver-rules=${local.map((h) => `MAP ${h} ~NOTFOUND`).join(",")}`,
		...(process.getuid?.() === 0 ? ["--no-sandbox"] : []),
	];
}

async function withBrowser<T>(browser: string, url: string, extra: string[], done: (stdout: string, profile: string, err: Error | null) => Promise<T>): Promise<T> {
	const profile = await newProfile();
	const args = [...browserArgs(profile), "--virtual-time-budget=8000", "--timeout=20000", ...extra.map((x) => x.replace("{profile}", profile)), url];
	try {
		const [stdout, err] = await new Promise<[string, (Error & { killed?: boolean }) | null]>((resolve) => {
			execFile(browser, args, { timeout: 40_000, maxBuffer: 20_000_000, windowsHide: true }, (e, out) => resolve([out, e]));
		});
		return await done(stdout, profile, err?.killed ? new Error("the browser took too long.") : err);
	} finally {
		await removeProfile(profile);
	}
}

async function captureWith(browser: string, url: string): Promise<Capture> {
	const profile = await newProfile();
	try {
		return await capture(browser, browserArgs(profile), url);
	} finally {
		await removeProfile(profile);
	}
}

const failed = (err: Error | null) => new Error(err?.message.startsWith("the browser") ? err.message : `the browser could not open the page${err ? ` (${err.message.split("\n")[0].slice(0, 200)})` : ""}.`);

const renderWith = (browser: string, url: string) =>
	withBrowser(browser, url, ["--dump-dom"], async (stdout, _profile, err) => {
		if (stdout.includes("<")) return stdout;
		throw failed(err);
	});

const screenshotWith = (browser: string, url: string, { width, height }: { width: number; height: number }) =>
	withBrowser(browser, url, [`--window-size=${width},${height}`, "--hide-scrollbars", `--screenshot=${join("{profile}", "page.jpg")}`], async (_out, profile, err) => {
		const data = await readFile(join(profile, "page.jpg")).catch(() => null);
		if (!data?.length) throw failed(err);
		return { data: new Uint8Array(data), mimeType: data[0] === 0x89 ? "image/png" : "image/jpeg" };
	});

// ---- files -----------------------------------------------------------------------------------

/** Every export goes into one folder, under a name made here: a web page can't talk an AI into writing elsewhere. */
export async function saveFiles(root: string, folder: string, files: { name: string; text: string }[], now = new Date()): Promise<string> {
	const clean = (s: string) => s.replace(/[^\w.-]+/g, "-").replace(/^[.-]+/, "").slice(0, 150) || "export";
	const stamp = now.toISOString().slice(0, 19).replace(/[T:]/g, "-");
	const dir = join(root, `${clean(folder)}-${stamp}`);
	await mkdir(dir, { recursive: true });
	for (const f of files) await writeFile(join(dir, clean(f.name)), f.text);
	return files.length === 1 ? join(dir, clean(files[0].name)) : dir;
}

export function readSiteRules(file: string): SiteRules | undefined {
	if (!existsSync(file)) return undefined;
	const rules = JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, "")) as SiteRules;
	const lists = [rules.never ?? [], rules.only ?? []];
	if (!lists.every((l) => Array.isArray(l) && l.every((s) => typeof s === "string")) || Object.values(rules.delaySeconds ?? {}).some((n) => typeof n !== "number"))
		throw new Error(`${file}: "never" and "only" must be lists of sites, and "delaySeconds" must map sites to numbers.`);
	return rules;
}

// ---- pdf -------------------------------------------------------------------------------------

async function pdf(bytes: Uint8Array): Promise<{ title: string; text: string }> {
	const { extractText, getDocumentProxy } = await import("unpdf");
	const doc = await getDocumentProxy(bytes);
	const { text } = await extractText(doc, { mergePages: false });
	const info = (await doc.getMetadata().catch(() => null))?.info as { Title?: unknown } | undefined;
	// Many PDFs carry a leftover file name as their title; that is no better than the address.
	const title = typeof info?.Title === "string" && info.Title.trim().length > 3 && !/^untitled|\.(docx?|pdf|tex|indd|dvi)$|^microsoft word/i.test(info.Title.trim()) ? info.Title.trim() : "";
	const pages = text.map((t, i) => `## Page ${i + 1}\n\n${t.trim()}`).filter((t) => !/^## Page \d+\n\n$/.test(t)).join("\n\n");
	return { title, text: pages };
}

export function nodePlatform(options: { exports?: string; siteRules?: SiteRules } = {}): Platform {
	const agent = dispatcher();
	const browser = findBrowser();
	return {
		fetch: (url, init) => undiciFetch(url, { ...init, dispatcher: agent }) as unknown as Promise<Response>,
		render: browser ? (url) => renderWith(browser, url) : undefined,
		capture: browser ? (url) => captureWith(browser, url) : undefined,
		screenshot: browser ? (url, size) => screenshotWith(browser, url, size) : undefined,
		saveFiles: options.exports ? (folder, files) => saveFiles(options.exports!, folder, files) : undefined,
		siteRules: options.siteRules,
		pdf,
		limits: { requests: 400, pagesPerCall: 40, concurrency: 4 },
	};
}
