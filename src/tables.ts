/** Tables and spreadsheets: reading tables out of a page's Markdown, and writing rows as CSV. */

export interface Table {
	/** The nearest heading above the table. */
	heading: string;
	columns: string[];
	rows: string[][];
}

const plain = (cell: string) => cell.replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/\*\*|`/g, "").replace(/\\\|/g, "|").replace(/\s+/g, " ").trim();
const cells = (line: string) => line.trim().replace(/^\||\|$/g, "").split(/(?<!\\)\|/).map(plain);

export function readTables(markdown: string): Table[] {
	const out: Table[] = [];
	let heading = "";
	let fenced = false;
	const lines = markdown.split("\n");
	for (let i = 0; i < lines.length; i++) {
		if (lines[i].startsWith("```")) fenced = !fenced;
		if (fenced) continue;
		const h = /^#{1,6} (.+)/.exec(lines[i]);
		if (h) heading = plain(h[1]);
		if (!lines[i].trim().startsWith("|") || !/^\s*\|(\s*:?-{3,}:?\s*\|)+\s*$/.test(lines[i + 1] ?? "")) continue;
		const columns = cells(lines[i]);
		const rows: string[][] = [];
		for (i += 2; i < lines.length && lines[i].trim().startsWith("|"); i++) rows.push(columns.map((_, c) => cells(lines[i])[c] ?? ""));
		i--;
		const kept = rows.filter((r) => r.some(Boolean));
		if (kept.length || columns.some(Boolean)) out.push({ heading, columns, rows: kept });
	}
	return out;
}

/** Text from a web page can start with "=" and run as a formula in Excel; a leading ' turns that off. */
function csvCell(value: string | number): string {
	let s = String(value);
	if (typeof value === "string" && /^[=+\-@\t\r]/.test(s) && !/^[+-]?[\d.,]+%?$/.test(s)) s = `'${s}`;
	return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export const toCsv = (rows: (string | number)[][]) => rows.map((r) => r.map(csvCell).join(",")).join("\r\n") + "\r\n";
