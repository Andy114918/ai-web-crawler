/** URL cleanup and the "never touch a private network" check. */

const TRACKING = /^(utm_\w+|fbclid|gclid|msclkid|mc_cid|mc_eid|igshid)$/i;
const SKIP_EXT =
	/\.(png|jpe?g|gif|webp|avif|svg|ico|bmp|css|js|mjs|map|json|woff2?|ttf|eot|mp[34]|m4[av]|avi|mov|webm|wav|ogg|zip|gz|tgz|rar|7z|exe|dmg|msi|apk|iso|docx?|xlsx?|pptx?)$/i;

/** One spelling per page: no fragment, no tracking parameters. */
export function normalizeUrl(input: string, base?: string): string {
	let text = input.trim();
	if (!base && !/^[a-z][a-z0-9+.-]*:/i.test(text)) text = `https://${text}`;
	const url = new URL(text, base);
	url.hash = "";
	for (const key of [...url.searchParams.keys()]) if (TRACKING.test(key)) url.searchParams.delete(key);
	return url.href;
}

export function looksLikePage(url: string): boolean {
	return !SKIP_EXT.test(new URL(url).pathname);
}

function privateV4(ip: string): boolean {
	const [a, b, c] = ip.split(".").map(Number);
	return (
		a === 0 || a === 10 || a === 127 || a >= 224 ||
		(a === 100 && b >= 64 && b <= 127) ||
		(a === 169 && b === 254) ||
		(a === 172 && b >= 16 && b <= 31) ||
		(a === 192 && b === 168) ||
		(a === 192 && b === 0 && (c === 0 || c === 2)) ||
		(a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) ||
		(a === 203 && b === 0 && c === 113)
	);
}

/** True for loopback, LAN, link-local (cloud metadata) and other non-public addresses. */
export function isPrivateIp(address: string): boolean {
	const ip = address.replace(/^\[|\]$/g, "").toLowerCase();
	if (/^\d+\.\d+\.\d+\.\d+$/.test(ip)) return privateV4(ip);
	if (!ip.includes(":")) return false;
	const dotted = ip.match(/^::(?:ffff:)?(\d+\.\d+\.\d+\.\d+)$/);
	if (dotted) return privateV4(dotted[1]);
	// Only 2000::/3 is public unicast. Inside it, refuse the ranges that wrap an IPv4 address.
	if (!/^[23][0-9a-f]{3}:/.test(ip)) return true;
	return /^(2002:|2001:0{0,4}:|2001:db8:)/.test(ip);
}

export function assertPublicUrl(href: string): URL {
	const url = new URL(href);
	if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error(`Only http and https pages can be read, not ${url.protocol}`);
	if (url.username || url.password) throw new Error("URLs with a username or password in them are not accepted.");
	const host = url.hostname.replace(/\.$/, "").toLowerCase();
	const isIp = host.startsWith("[") || /^[\d.]+$/.test(host);
	if (isPrivateIp(host) || (!isIp && (!host.includes(".") || /(^|\.)(localhost|local|internal|lan|intranet|home\.arpa)$/.test(host))))
		throw new Error(`${host} is a private or local address, which this crawler does not read.`);
	return url;
}

const bare = (host: string) => host.replace(/^www\./, "");

export function sameSite(url: string, start: string, includeSubdomains = false): boolean {
	const a = bare(new URL(url).hostname);
	const b = bare(new URL(start).hostname);
	return a === b || (includeSubdomains && a.endsWith(`.${b}`));
}

/** Path filter: plain text means "starts with", and * matches anything. */
export function pathMatches(url: string, patterns: string[]): boolean {
	const { pathname, search } = new URL(url);
	const path = pathname + search;
	return patterns.some((p) => {
		const pattern = p.startsWith("/") || p.startsWith("*") ? p : `/${p}`;
		// Matched piece by piece, not with a RegExp, so a pattern can't cause runaway backtracking.
		const [head, ...rest] = pattern.split("*");
		if (!path.startsWith(head)) return false;
		let at = head.length;
		for (const piece of rest) {
			const found = path.indexOf(piece, at);
			if (found < 0) return false;
			at = found + piece.length;
		}
		return true;
	});
}
