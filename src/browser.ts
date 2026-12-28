/** Opens a page in the installed Chrome or Edge and listens to the JSON it loads. */

import { spawn } from "node:child_process";
import type { Readable, Writable } from "node:stream";
import type { Exchange } from "./data";

export interface Capture {
	url: string;
	html: string;
	exchanges: Exchange[];
}

const MAX_BODY = 8_000_000;
const MAX_EXCHANGES = 80;

/**
 * Talks to the browser over a private pipe, not a network port, so nothing else on the computer can take control of it.
 */
export async function capture(browser: string, args: string[], url: string, limitMs = 30_000): Promise<Capture> {
	const child = spawn(browser, [...args, "--remote-debugging-pipe", "about:blank"], { stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"], windowsHide: true });
	const toBrowser = child.stdio[3] as Writable;
	const fromBrowser = child.stdio[4] as Readable;
	const waiting = new Map<number, { resolve: (x: any) => void; reject: (e: Error) => void }>();
	const listeners: ((method: string, params: any) => void)[] = [];
	let id = 0;
	let chunks: Buffer[] = [];
	const stop = (why: string) => {
		for (const w of waiting.values()) w.reject(new Error(why));
		waiting.clear();
	};
	child.on("error", () => stop("the browser could not be started."));
	child.on("exit", () => stop("the browser closed before the page finished loading."));
	toBrowser.on("error", () => {});
	fromBrowser.on("error", () => {});
	fromBrowser.on("data", (data: Buffer) => {
		let from = 0;
		for (let end = data.indexOf(0); end >= 0; end = data.indexOf(0, from)) {
			const message = JSON.parse(Buffer.concat([...chunks, data.subarray(from, end)]).toString("utf8"));
			chunks = [];
			from = end + 1;
			if (message.id) {
				const w = waiting.get(message.id);
				waiting.delete(message.id);
				if (message.error) w?.reject(new Error(message.error.message));
				else w?.resolve(message.result);
			} else for (const l of listeners) l(message.method, message.params);
		}
		if (from < data.length) chunks.push(data.subarray(from));
	});
	const send = (method: string, params: object = {}, sessionId?: string) =>
		new Promise<any>((resolve, reject) => {
			waiting.set(++id, { resolve, reject });
			toBrowser.write(`${JSON.stringify({ id, method, params, sessionId })}\0`);
		});
	const deadline = Date.now() + limitMs;
	const timer = setTimeout(() => {
		stop("the browser took too long.");
		child.kill();
	}, limitMs + 10_000);

	try {
		const { targetId } = await send("Target.createTarget", { url: "about:blank" });
		const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
		const page = (method: string, params?: object) => send(method, params, sessionId);

		const requests = new Map<string, Exchange & { wanted: boolean }>();
		const bodies: Promise<unknown>[] = [];
		const done: Exchange[] = [];
		const open = new Set<string>();
		let loaded = false;
		let quietSince = Date.now();
		listeners.push((method, p) => {
			if (method === "Page.loadEventFired") loaded = true;
			else if (method === "Network.requestWillBeSent") {
				quietSince = Date.now();
				open.add(p.requestId);
				if (p.type === "XHR" || p.type === "Fetch")
					requests.set(p.requestId, { url: p.request.url, method: p.request.method, headers: p.request.headers, body: p.request.postData ?? "", response: "", wanted: !(p.request.hasPostData && !p.request.postData) });
			} else if (method === "Network.requestWillBeSentExtraInfo") {
				// The full headers, cookies included, arrive separately. Only their names matter here.
				const r = requests.get(p.requestId);
				if (r) r.headers = { ...r.headers, ...Object.fromEntries(Object.keys(p.headers).filter((h) => !h.startsWith(":")).map((h) => [h, r.headers[h] ?? "(sent)"])) };
			} else if (method === "Network.responseReceived") {
				const r = requests.get(p.requestId);
				if (r && (p.response.status !== 200 || !/json|javascript|text\/plain/i.test(p.response.mimeType))) r.wanted = false;
			} else if (method === "Network.loadingFinished" || method === "Network.loadingFailed") {
				quietSince = Date.now();
				open.delete(p.requestId);
				const r = requests.get(p.requestId);
				if (method.endsWith("Finished") && r?.wanted && done.length + bodies.length < MAX_EXCHANGES && p.encodedDataLength < MAX_BODY)
					bodies.push(
						page("Network.getResponseBody", { requestId: p.requestId }).then((b) => {
							const text = b.base64Encoded ? Buffer.from(b.body, "base64").toString("utf8") : b.body;
							if (text.length <= MAX_BODY) done.push({ url: r.url, method: r.method, headers: r.headers, body: r.body, response: text });
						}).catch(() => {}),
					);
			}
		});
		await page("Network.enable", { maxTotalBufferSize: 60_000_000, maxResourceBufferSize: MAX_BODY });
		await page("Page.enable");
		const nav = await page("Page.navigate", { url });
		if (nav.errorText) throw new Error(`the browser could not open the page (${nav.errorText}).`);

		const quiet = async (ms: number, until: number) => {
			// Some pages never go fully quiet (chat widgets, live updates), so a few open requests are fine after a while.
			while (Date.now() < until && !(loaded && Date.now() - quietSince > ms && (open.size === 0 || Date.now() - quietSince > ms * 3))) await new Promise((r) => setTimeout(r, 100));
		};
		await quiet(1200, deadline - 6000);
		// Lists often load when they scroll into view. The page notices the scroll when it next redraws, which can take
		// seconds on a slow computer, so wait for two redraws rather than for a fixed time.
		const redrawn = page("Runtime.evaluate", {
			expression: "new Promise((done) => { scrollTo(0, document.body ? document.body.scrollHeight : 0); requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(done, 100))); })",
			awaitPromise: true,
		}).catch(() => {});
		await Promise.race([redrawn, new Promise((r) => setTimeout(r, Math.max(1000, Math.min(8000, deadline - Date.now()))))]);
		quietSince = Date.now();
		await quiet(1000, Math.max(Date.now() + 2000, Math.min(deadline, Date.now() + 5000)));
		await Promise.all(bodies);
		const { result } = await page("Runtime.evaluate", { expression: "JSON.stringify([location.href, document.documentElement.outerHTML])", returnByValue: true });
		const [finalUrl, html] = JSON.parse(result.value) as [string, string];
		return { url: finalUrl, html, exchanges: done };
	} finally {
		clearTimeout(timer);
		await Promise.race([send("Browser.close").catch(() => {}), new Promise((r) => setTimeout(r, 2000))]);
		child.kill();
	}
}
