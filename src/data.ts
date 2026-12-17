// hb history / report / bookmarks / downloads.

import { HbError, request, print, takeFlag, takeOpt } from "./common";

const domainOf = (u: string) => { try { return new URL(u).hostname.replace(/^www\./, ""); } catch { return ""; } };
const isWeb = (u: string) => /^https?:/.test(u);
const iso = (t: number) => new Date(t).toLocaleString("sv-SE").replace(" ", "T");

export async function history(args: string[]) {
  const json = takeFlag(args, "--json");
  const domains = takeFlag(args, "--domains");
  const days = Number(takeOpt(args, "--days") ?? 1);
  const limit = Number(takeOpt(args, "--limit") ?? 200);
  const text = args.join(" ");
  const items = (await request("history.search", { text, days, limit: domains ? 0 : limit }, 60000))
    .filter((i: any) => isWeb(i.url));
  if (domains) {
    const by = new Map<string, { domain: string; visits: number; pages: number; last_visit: number; top_title: string; top: number }>();
    for (const i of items) {
      const d = domainOf(i.url);
      const e = by.get(d) ?? { domain: d, visits: 0, pages: 0, last_visit: 0, top_title: "", top: -1 };
      e.visits += i.visitCount; e.pages++; e.last_visit = Math.max(e.last_visit, i.lastVisitTime);
      if (i.visitCount > e.top) { e.top = i.visitCount; e.top_title = i.title; }
      by.set(d, e);
    }
    const rows = [...by.values()].sort((a, b) => b.visits - a.visits).slice(0, limit || undefined)
      .map(({ top, ...r }) => ({ ...r, last_visit: iso(r.last_visit) }));
    if (json) return print(rows);
    for (const r of rows) console.log(`${String(r.visits).padStart(5)}  ${String(r.pages).padStart(4)}p  ${r.domain}\t${r.top_title ?? ""}`);
    return;
  }
  const rows = items.slice(0, limit || undefined).map((i: any) => ({
    url: i.url, title: i.title, total_visits: i.visitCount, last_visit: iso(i.lastVisitTime),
  }));
  if (json) return print(rows);
  for (const r of rows) console.log(`${r.last_visit.slice(5, 16)}  ${r.title || "(untitled)"}\t${r.url}`);
}

// A plain markdown report of what you did in the browser.
export async function report(args: string[]) {
  const json = takeFlag(args, "--json");
  const days = Number(takeOpt(args, "--days") ?? 1);
  const visits = (await request("history.visits", { days }, 120000)).filter((v: any) => isWeb(v.url));
  if (json) return print(visits);
  const since = new Date(Date.now() - days * 864e5);
  const byDomain = new Map<string, { n: number; titles: Map<string, number>; first: number; last: number }>();
  const byHour = new Array(24).fill(0);
  for (const v of visits) {
    const d = domainOf(v.url);
    const e = byDomain.get(d) ?? { n: 0, titles: new Map(), first: v.time, last: v.time };
    e.n++; e.last = v.time;
    const t = (v.title || v.url).slice(0, 90);
    e.titles.set(t, (e.titles.get(t) ?? 0) + 1);
    byDomain.set(d, e);
    byHour[new Date(v.time).getHours()]++;
  }
  const top = [...byDomain.entries()].sort((a, b) => b[1].n - a[1].n);
  const out: string[] = [];
  out.push(`# Browser report: ${days === 1 ? "last 24 hours" : `last ${days} days`}`);
  out.push(`\n${visits.length} visits on ${byDomain.size} sites since ${since.toLocaleString("en-GB")}.`);
  if (visits.length) {
    const first = new Date(visits[0].time), last = new Date(visits[visits.length - 1].time);
    out.push(`First at ${first.toLocaleTimeString("en-GB").slice(0, 5)}, last at ${last.toLocaleTimeString("en-GB").slice(0, 5)}.`);
  }
  out.push(`\n## Sites\n`);
  for (const [d, e] of top.slice(0, 15)) {
    out.push(`- **${d}**: ${e.n} visit${e.n === 1 ? "" : "s"}`);
    const titles = [...e.titles.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3);
    for (const [t, n] of titles) out.push(`  - ${t}${n > 1 ? ` (${n})` : ""}`);
  }
  out.push(`\n## Hours\n`);
  const max = Math.max(1, ...byHour);
  for (let h = 0; h < 24; h++)
    if (byHour[h]) out.push(`\`${String(h).padStart(2, "0")}:00\` ${"█".repeat(Math.ceil((byHour[h] / max) * 30))} ${byHour[h]}`);
  console.log(out.join("\n"));
}

export async function bookmarks(args: string[]) {
  const sub = args[0];
  if (sub === "add") {
    const [, url, ...title] = args;
    if (!url) throw new HbError("hb bookmarks add URL [TITLE]");
    return print(await request("bookmarks.add", { url, title: title.join(" ") || undefined }));
  }
  if (sub === "rm") return print(await request("bookmarks.remove", { id: args[1] }));
  const json = takeFlag(args, "--json");
  if (sub === "tree") return print(await request("bookmarks.tree"));
  const query = args.join(" ");
  const items = query
    ? await request("bookmarks.search", { query })
    : flatten(await request("bookmarks.tree"));
  const rows = items.filter((b: any) => b.url);
  if (json) return print(rows);
  for (const b of rows) console.log(`${b.id}\t${b.title}\t${b.url}`);
}

function flatten(nodes: any[], path: string[] = []): any[] {
  const out: any[] = [];
  for (const n of nodes) {
    if (n.url) out.push({ ...n, folder: path.join("/") });
    if (n.children) out.push(...flatten(n.children, n.title ? [...path, n.title] : path));
  }
  return out;
}

export async function downloads(args: string[]) {
  const sub = args[0];
  const id = Number(args[1]);
  switch (sub) {
    case "pause": case "resume": case "cancel": case "open": case "reveal":
      return print(await request(`downloads.${sub}`, { id }) ?? "ok");
    case "get": return print(await request("downloads.download", { url: args[1], filename: args[2] }));
  }
  const json = takeFlag(args, "--json");
  const limit = Number(takeOpt(args, "--limit") ?? 20);
  const rows = await request("downloads.list", { limit });
  if (json) return print(rows);
  for (const d of rows)
    console.log(`${d.id}\t${d.state}${d.paused ? " (paused)" : ""}\t${d.file || d.url}`);
}
