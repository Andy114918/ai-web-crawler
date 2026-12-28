# ai-web-crawler

![Demo: reading a page, reading it again from the saved copy, then crawling a site](docs/demo.gif)

**Your own web crawler, inside your AI tool.** Ask Claude, Cursor, VS Code or any other MCP app to read a page, crawl a site, or tell you what changed. No API key, no credits, no company in the middle.

[![AI Web Crawler MCP server](https://mcprush.com/badge/ai-web-crawler-mcp/card.svg)](https://mcprush.com/to/ai-web-crawler-mcp?ref=badge)

| Tool | What it does |
|---|---|
| `scrape` | Reads one page as clean Markdown, without menus and ads. Can also return links and structured data (JSON-LD) |
| `batch_scrape` | Reads up to 10 pages at once |
| `crawl` | Follows a site's links and saves the pages, with limits on count, depth and paths |
| `map` | Lists a site's pages from its sitemaps, without reading them all |
| `search_saved` | Full-text search over everything you've already read |
| `check_changes` | Shows which text was added or removed since the last visit |
| `find_data` | Finds the public data (JSON) behind a page that shows a list, such as jobs, products or events, and remembers it |
| `get_data` | Reads that data again in one step, page after page, with filters, and can save it as CSV or JSON |
| `extract_tables` | Pulls a page's tables into rows, and can save them as CSV |
| `screenshot` | Takes a picture of a page, for charts and layouts |
| `export_saved` | Saves the pages you've read as CSV, JSON or Markdown files |

Stack Overflow, Hacker News, npm and GitHub repositories are read through their free official APIs. RSS and Atom feeds work too.

Pages are saved on your computer, so asking again is instant. When a saved copy gets old, the crawler asks the site whether the page changed and downloads it again only if it did (on sites that support that).

## Claude Desktop: install with one file

1. Download [`ai-web-crawler.mcpb`](https://github.com/Andy114918/ai-web-crawler/releases/latest/download/ai-web-crawler.mcpb).
2. In Claude Desktop, open the **Extensions** settings, choose **Advanced settings → Install Extension**, and pick the file.
3. In a new chat, say: *Use AI Web Crawler to read example.com*.

It needs Node.js 22.19 or newer. For other apps, use the quickstart below.

## Quickstart: 5 minutes

With [Node.js 22.19+](https://nodejs.org) and Git installed:

```bash
git clone https://github.com/Andy114918/ai-web-crawler.git
cd ai-web-crawler
node dist/crawler.mjs scrape https://example.com
```

Then connect it to your AI app. For Claude Code, from the same folder:

```bash
claude mcp add --scope user web-crawler -- node "$PWD/dist/crawler.mjs"
```

Using Claude Desktop, Cursor or VS Code? See [Set it up yourself](#set-it-up-yourself), step 3.

## What you need to install

| Software | Needed? | What it's for | Get it |
|---|---|---|---|
| **Node.js 22.19 or newer** | **Yes** | Runs the crawler | [nodejs.org](https://nodejs.org) (choose the LTS version) |
| **An AI app that supports MCP** | **Yes** | Where you use it: Claude Desktop, Claude Code, Cursor, VS Code and others | You probably have one |
| Google Chrome or Microsoft Edge | Recommended | Reading pages built with JavaScript | Windows already has Edge |
| Git | Optional | Downloading with `git clone` instead of a ZIP | [git-scm.com](https://git-scm.com) |

It runs in AI apps on the same computer, so phone and web apps can't use it.

That's all. There's no `npm install`, no database to set up, no API key and no account. The crawler is one ready-to-run file, [`dist/crawler.mjs`](dist/crawler.mjs).

<details>
<summary>Install from the command line instead</summary>

| System | Command |
|---|---|
| Windows (PowerShell) | `winget install OpenJS.NodeJS.LTS` |
| Mac ([Homebrew](https://brew.sh)) | `brew install node` |
| Linux | Use [nodejs.org/en/download](https://nodejs.org/en/download); the version in your system's package manager is often too old |

</details>

Check it in a **new** terminal window. It should print `v22.19.0` or higher:

```bash
node -v
```

## Let your AI set it up

If your AI tool can run commands on your computer (Claude Code, Cursor or VS Code in agent mode), paste this:

> Set up this web crawler for me: https://github.com/Andy114918/ai-web-crawler. Read AGENTS.md in the repo first and follow it step by step. Ask before you install anything.

If it can't, download the ZIP, attach `AGENTS.md` to your chat, and ask it to guide you.

## Set it up yourself

**1. Download it.** Click the green **Code** button above → **Download ZIP**, and unzip it somewhere permanent, such as your Documents folder. Or, with Git:

```bash
git clone https://github.com/Andy114918/ai-web-crawler.git
```

Your AI app will point to this folder, so don't move or rename it later.

**2. Test it.** Open a terminal in that folder and run:

```bash
node dist/crawler.mjs scrape https://example.com
```

You should see a short page titled "Example Domain".

**3. Connect your AI app.** For Claude Code, Cursor and VS Code, one command does it, and backs up any settings file it changes:

```bash
node dist/crawler.mjs setup
```

Add `--dry-run` to see what it would do first. It also prints the exact text to paste for Claude Desktop. To do it by hand instead:

Everywhere below, replace the path with the full path to **your** `crawler.mjs`. On Windows, write each `\` twice inside JSON files.

<details open>
<summary><b>Claude Desktop</b></summary>

1. Open **Settings → Desktop app**, click **Manage** next to **Extensions**, then **Edit config** under **Local MCP servers**. In older versions it's **Settings → Developer → Edit Config**.
2. **Quit Claude completely:** on Windows, right-click its icon near the clock → **Quit**; on Mac, press Cmd+Q. Claude saves its own settings to this file, so an edit made while it's running can be lost.
3. Open `claude_desktop_config.json` in a text editor. If it already has `"mcpServers": {`, add only the `"web-crawler"` part inside it, with a comma between servers. Keep everything else in the file. If it doesn't, add the whole `"mcpServers"` block:

```json
{
  "mcpServers": {
    "web-crawler": {
      "command": "node",
      "args": ["C:\\Users\\YOU\\Documents\\ai-web-crawler\\dist\\crawler.mjs"]
    }
  }
}
```

4. Save, and open Claude again.

</details>

<details>
<summary><b>Claude Code</b></summary>

```bash
claude mcp add --scope user web-crawler -- node "/full/path/to/ai-web-crawler/dist/crawler.mjs"
```

Check it with `claude mcp get web-crawler`. It should say **Connected**.

</details>

<details>
<summary><b>Cursor</b></summary>

Edit `~/.cursor/mcp.json` (on Windows, `C:\Users\YOU\.cursor\mcp.json`), then restart Cursor:

```json
{
  "mcpServers": {
    "web-crawler": {
      "command": "node",
      "args": ["/full/path/to/ai-web-crawler/dist/crawler.mjs"]
    }
  }
}
```

</details>

<details>
<summary><b>VS Code</b></summary>

Open the Command Palette and run **MCP: Open User Configuration**. VS Code uses `servers`, not `mcpServers`:

```json
{
  "servers": {
    "web-crawler": {
      "type": "stdio",
      "command": "node",
      "args": ["/full/path/to/ai-web-crawler/dist/crawler.mjs"]
    }
  }
}
```

</details>

<details>
<summary><b>Any other MCP app</b></summary>

Add a local (stdio) server with the command `node` and one argument: the full path to `dist/crawler.mjs`.

</details>

**4. Try it.** In a new chat, say:

> Use web-crawler to read example.com

## Things to ask

- *Use web-crawler to crawl the docs at example.com/docs, 30 pages, and summarize how login works.*
- *Use web-crawler to list the pages on example.com about pricing.*
- *Use web-crawler to check what changed on example.com/careers since last time.*
- *Search my saved pages for "refund policy".*
- *Use web-crawler to find the data behind jobs.ashbyhq.com/example and save every open job as CSV.*

Say "web-crawler" by name if your AI app also has its own web tools.

## If something goes wrong

| Problem | Fix |
|---|---|
| `node` is not recognized | Install Node.js, then open a **new** terminal and restart your AI app |
| Error mentioning `node:sqlite`, or a crash on start | Your Node.js is too old. Run `node -v`; you need 22.19 or newer |
| The crawler doesn't show up | Quit the AI app completely and reopen it. Then check that the path is right and the JSON has no missing or extra commas |
| Your edit to the Claude Desktop file disappeared | Claude was running when you saved. Quit it first, then edit again |
| "The site refuses automated readers" or a robots.txt message | That site doesn't allow crawlers. Try another source |
| "Very little text found" | The page needs a browser. Install Chrome or Edge |

**Update:** download the ZIP again over the same folder, or run `git pull` in it, then restart your AI app.

**Remove:** delete the `web-crawler` entry from your AI app and delete the folder. To delete saved pages too, delete `.ai-web-crawler` in your home folder.

## From the command line

```bash
node dist/crawler.mjs scrape https://example.com
node dist/crawler.mjs crawl https://example.com --pages 50 --out ./pages
node dist/crawler.mjs map https://example.com pricing
```

## What it won't do

- **Ignore robots.txt.** Sites can say which pages crawlers may read, and this one listens, keeps to their requested pace, and says who it is (`AIWebCrawler`).
- **Get past logins, paywalls, CAPTCHAs or bot checks.** Some big sites, LinkedIn for one, refuse crawlers. You'll get a plain message saying so.
- **Search the web.** It reads addresses you or your AI give it; most AI tools already have web search to find them.
- **Use private data.** `find_data` works signed out and only remembers public data. If a page gets its data with a key or a session, it tells you and leaves it alone.
- **Reach your private network.** Local and internal addresses are refused.

You're responsible for how you use it: check a site's terms before crawling a lot of it or republishing its content.

## Settings

| Variable | Meaning |
|---|---|
| `CRAWLER_DATA` | Folder for saved pages. Default: `.ai-web-crawler` in your home folder. Delete the folder to forget everything |
| `CRAWLER_BROWSER` | Path to a Chromium-based browser, or `off` to never use one |
| `CRAWLER_EXPORTS` | Folder for exported files. Default: `ai-web-crawler-exports` in your home folder |
| `HTTPS_PROXY` | Used if your network needs a proxy |

### Your own site rules

To limit what the crawler may read, create `rules.json` in the `.ai-web-crawler` folder, then restart your AI app. Every part is optional, and subdomains are included:

```json
{
  "never": ["example.com"],
  "only": ["docs.python.org", "wikipedia.org"],
  "delaySeconds": { "smallsite.org": 5 }
}
```

These add to each site's robots.txt; they can't switch it off.

### Pages built with JavaScript

If a page looks empty without JavaScript, the crawler opens it in your installed Chrome or Edge, invisibly and in a temporary profile, so your own logins and history are never involved.

## Working on the code

```
src/crawler.ts   the engine: fetching, robots.txt, saving, crawl, map, changes
src/html.ts      HTML to Markdown
src/store.ts     saved pages and search (SQLite)
src/data.ts      finding and reading the data behind pages
src/browser.ts   listening to a page in Chrome or Edge
src/official.ts  sites read through their own API
src/feed.ts      RSS and Atom
src/tables.ts    tables and CSV
src/setup.ts     the setup command
src/tools.ts     the MCP tools
src/node.ts      network, browser and PDF parts
src/cli.ts       starts the MCP server, and the command-line tool
```

```bash
npm install
npm run type-check
npm run build   # rebuilds dist/crawler.mjs; commit it with your change
npm run bundle  # packs ai-web-crawler.mcpb and updates server.json, for a release
npm test
```

## License

MIT
