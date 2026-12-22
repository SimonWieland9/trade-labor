import { createClient } from "npm:@supabase/supabase-js@2";
import { extractText, getDocumentProxy } from "npm:unpdf@0.12.1";
// Offizieller NBA-Verletzungsbericht (PDF, stündlich): https://ak-static.cms.nba.com/referee/injury/Injury-Report_<Datum>_<hh>_<mm><AM|PM>.pdf (US-Ostküstenzeit)
const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
async function cfg(key: string) { const { data } = await db.from("app_config").select("value").eq("key", key).maybeSingle(); return data?.value as string | undefined; }
async function log(ok: boolean, info: string) { await db.from("fetch_log").insert({ source: "NBA-Verletzungen", ok, info: info.slice(0, 2000) }); }
const UA = { "user-agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124 Safari/537.36", accept: "*/*" };
const get = (u: string) => fetch(u, { headers: UA, signal: AbortSignal.timeout(20000) });
// Liste der Berichte von official.nba.com, neuester zuerst (Dateiname: Datum, Stunde, Minute, AM/PM)
async function latest(): Promise<{ url: string; buf: Uint8Array } | null> {
  const html = await (await get("https://official.nba.com/nba-injury-report-2026-27-season/")).text();
  const names = [...new Set([...html.matchAll(/Injury-Report_(\d{4}-\d{2}-\d{2})_(\d{2})_(\d{2})(AM|PM)\.pdf/g)].map((m) => m[0]))];
  const key = (n: string) => { const m = n.match(/_(\d{4}-\d{2}-\d{2})_(\d{2})_(\d{2})(AM|PM)/)!; const h = (+m[2] % 12) + (m[4] === "PM" ? 12 : 0); return m[1] + String(h).padStart(2, "0") + m[3]; };
  names.sort((a, b) => key(b).localeCompare(key(a)));
  for (const n of names.slice(0, 4)) {
    const url = "https://ak-static.cms.nba.com/referee/injury/" + n;
    const r = await get(url);
    if (r.ok) return { url, buf: new Uint8Array(await r.arrayBuffer()) };
    await r.body?.cancel();
  }
  return null;
}
const TEAMS: Record<string, string> = { "Atlanta Hawks": "ATL", "Boston Celtics": "BOS", "Brooklyn Nets": "BRK", "Charlotte Hornets": "CHO", "Chicago Bulls": "CHI", "Cleveland Cavaliers": "CLE", "Dallas Mavericks": "DAL", "Denver Nuggets": "DEN", "Detroit Pistons": "DET", "Golden State Warriors": "GSW", "Houston Rockets": "HOU", "Indiana Pacers": "IND", "LA Clippers": "LAC", "Los Angeles Clippers": "LAC", "Los Angeles Lakers": "LAL", "Memphis Grizzlies": "MEM", "Miami Heat": "MIA", "Milwaukee Bucks": "MIL", "Minnesota Timberwolves": "MIN", "New Orleans Pelicans": "NOP", "New York Knicks": "NYK", "Oklahoma City Thunder": "OKC", "Orlando Magic": "ORL", "Philadelphia 76ers": "PHI", "Phoenix Suns": "PHO", "Portland Trail Blazers": "POR", "Sacramento Kings": "SAC", "San Antonio Spurs": "SAS", "Toronto Raptors": "TOR", "Utah Jazz": "UTA", "Washington Wizards": "WAS" };
const TN = Object.keys(TEAMS).sort((a, b) => b.length - a.length);
// Zeilen: [Datum] [Zeit (ET)] [Spiel] [Team] Nachname, Vorname Status Grund; Grund kann auf der nächsten Zeile weitergehen
function parse(pages: string[]) {
  const rows: any[] = []; let date = "", team = "", last: any = null;
  for (const raw of pages.join("\n").split("\n")) {
    let l = raw.trim(); if (!l || /^(Injury Report:|Page \d+ of|Game Date Game Time)/.test(l)) continue;
    const d = l.match(/^(\d{2})\/(\d{2})\/(\d{4})\s+/); if (d) { date = `${d[3]}-${d[1]}-${d[2]}`; l = l.slice(d[0].length); }
    l = l.replace(/^\d{2}:\d{2}\s*\(ET\)\s+/, "").replace(/^[A-Z]{2,4}@[A-Z]{2,4}\s+/, "");
    const t = TN.find((n) => l.startsWith(n + " ") || l === n); if (t) { team = TEAMS[t]; l = l.slice(t.length).trim(); last = null; }
    if (!l || /^NOT YET SUBMITTED/.test(l)) continue;
    const m = l.match(/^([^,]+),\s*(.+?)\s+(Out|Questionable|Doubtful|Probable|Available)\b\s*(.*)$/);
    if (m && date && team) { last = { game_date: date, team, name: `${m[2].trim()} ${m[1].trim()}`, status: m[3], reason: m[4].trim() }; rows.push(last); }
    else if (last) last.reason = (last.reason + " " + l).trim().slice(0, 300);
  }
  return rows;
}
Deno.serve(async (req) => {
  const u = new URL(req.url);
  const key = req.headers.get("x-cron-key") ?? u.searchParams.get("k");
  if (!key || key !== (await cfg("cron_key"))) return new Response("forbidden", { status: 403 });
  let step = "Liste";
  try {
    const got = await latest();
    if (!got) { await log(false, "kein Bericht gefunden"); return new Response("none"); }
    step = "PDF lesen " + got.url.split("/").pop() + " " + got.buf.length + " Bytes";
    const pdf = await getDocumentProxy(got.buf);
    const { text } = await extractText(pdf, { mergePages: false });
    await db.from("snapshots").upsert({ kind: "nba_injury_text", data: { url: got.url, pages: text }, fetched_at: new Date().toISOString() });
    step = "auswerten";
    const rows = parse(text as string[]), rep = got.url.split("/").pop()!, now = new Date().toISOString();
    const uniq = new Map(rows.map((r) => [r.game_date + "|" + r.name, { ...r, report: rep, fetched_at: now }]));
    if (uniq.size) { const { error } = await db.from("nba_injury_game").upsert([...uniq.values()]); if (error) throw new Error(error.message); }
    // Wer im neuen Bericht seines Teams für diesen Tag fehlt, ist nicht mehr gemeldet
    const dt = new Map<string, Set<string>>(); for (const r of uniq.values()) { if (!dt.has(r.game_date)) dt.set(r.game_date, new Set()); dt.get(r.game_date)!.add(r.team); }
    for (const [gd, ts] of dt) await db.from("nba_injury_game").update({ status: "Available", reason: "nicht mehr im Bericht", report: rep, fetched_at: now }).eq("game_date", gd).in("team", [...ts]).neq("report", rep);
    await log(true, `${rep}: ${uniq.size} Spieler`);
    return new Response(JSON.stringify({ rep, n: uniq.size, sample: [...uniq.values()].slice(0, 8) }), { headers: { "content-type": "application/json" } });
  } catch (e) { await log(false, "FEHLER bei " + step + ": " + (e as Error).message); return new Response("err " + (e as Error).message, { status: 500 }); }
});
