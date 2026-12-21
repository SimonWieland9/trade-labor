import { createClient } from "npm:@supabase/supabase-js@2";

const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
const LEAGUE_ID = "15384";
const MY_TEAM_ID = "12";
const PO_START = "2027-03-15", PO_END = "2027-04-04";

// ---------- helpers ----------
const TEAM_MAP: Record<string, string> = {
  GS: "GSW", SA: "SAS", NO: "NOP", NOR: "NOP", NY: "NYK", PHX: "PHO", BKN: "BRK", BRO: "BRK", BK: "BRK",
  CHA: "CHO", WSH: "WAS", UTAH: "UTA", LA: "LAC", OKL: "OKC", SAN: "SAS",
};
const normTeam = (t?: string) => { if (!t) return ""; const u = t.toUpperCase(); return TEAM_MAP[u] ?? u; };
async function log(source: string, ok: boolean, info: string) {
  await db.from("fetch_log").insert({ source, ok, info: info.slice(0, 2000) });
}
async function cfg(key: string) {
  const { data } = await db.from("app_config").select("value").eq("key", key).maybeSingle();
  return data?.value as string | undefined;
}
async function setCfg(rows: Record<string, string>) {
  const now = new Date().toISOString();
  await db.from("app_config").upsert(Object.entries(rows).map(([key, value]) => ({ key, value, updated_at: now })));
}
async function saveSnap(kind: string, data: unknown) {
  await db.from("snapshots").upsert({ kind, data, fetched_at: new Date().toISOString() });
}
// Yahoo JSON: arrays of single-key objects -> one object
function merge(arr: any): any {
  const o: any = {};
  if (!Array.isArray(arr)) return arr ?? {};
  for (const x of arr) if (x && typeof x === "object" && !Array.isArray(x)) Object.assign(o, x);
  return o;
}
function list(coll: any, key: string): any[] {
  if (!coll) return [];
  const out: any[] = [];
  for (const k of Object.keys(coll)) if (k !== "count" && coll[k]?.[key]) out.push(coll[k][key]);
  return out;
}

// ---------- Yahoo ----------
async function yahooToken(): Promise<string> {
  const exp = await cfg("yahoo_expires_at");
  const at = await cfg("yahoo_access_token");
  if (at && exp && new Date(exp) > new Date()) return at;
  const rt = await cfg("yahoo_refresh_token");
  if (!rt) throw new Error("Yahoo noch nicht verbunden");
  const id = Deno.env.get("YAHOO_CLIENT_ID")!.trim(), sec = Deno.env.get("YAHOO_CLIENT_SECRET")!.trim();
  const r = await fetch("https://api.login.yahoo.com/oauth2/get_token", {
    method: "POST",
    headers: { Authorization: "Basic " + btoa(`${id}:${sec}`), "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: rt, redirect_uri: "https://halkucubhnaesmfhcmxv.supabase.co/functions/v1/yahoo-auth", client_id: id, client_secret: sec }),
  });
  const t = await r.json();
  if (!r.ok || !t.access_token) throw new Error("Token-Refresh fehlgeschlagen: " + JSON.stringify(t));
  await setCfg({
    yahoo_access_token: t.access_token,
    yahoo_refresh_token: t.refresh_token ?? rt,
    yahoo_expires_at: new Date(Date.now() + (t.expires_in ?? 3600) * 1000 - 60000).toISOString(),
  });
  return t.access_token;
}
async function yget(token: string, path: string) {
  const r = await fetch(`https://fantasysports.yahooapis.com/fantasy/v2/${path}${path.includes("?") ? "&" : "?"}format=json`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  const txt = await r.text();
  if (!r.ok) throw new Error(`Yahoo ${r.status} ${path}: ${txt.slice(0, 300)}`);
  return JSON.parse(txt).fantasy_content;
}
function parsePlayer(p: any) {
  const info = merge(p[0]);
  const out: any = {
    key: info.player_key, id: info.player_id, name: info.name?.full, team: normTeam(info.editorial_team_abbr),
    status: info.status ?? "", status_full: info.status_full ?? "", injury: info.injury_note ?? "",
    pos: (info.eligible_positions ?? []).map((x: any) => x.position).filter((x: string) => !["Util", "G", "F", "IL", "IL+", "BN"].includes(x)),
    rank: undefined as number | undefined,
  };
  for (const part of p.slice(1)) {
    if (part?.player_stats) {
      const st: Record<string, string> = {};
      for (const s of part.player_stats.stats ?? []) st[s.stat.stat_id] = s.stat.value;
      out.stats = st;
    }
    if (part?.ownership) out.ownership = part.ownership;
  }
  return out;
}
async function fetchYahoo() {
  const token = await yahooToken();
  const game = merge((await yget(token, "game/nba")).game);
  const gk = game.game_key;
  const lk = `${gk}.l.${LEAGUE_ID}`;
  const prevSeason = String(Number(game.season) - 1);

  // standings + rosters
  const st = (await yget(token, `league/${lk}/standings`)).league;
  const teams = list(st[1].standings[0].teams, "team").map((t: any) => {
    const i = merge(t[0]); const s = t[2]?.team_standings ?? {};
    const ot = s.outcome_totals ?? {};
    return { key: i.team_key, id: String(i.team_id), name: i.name, rank: Number(s.rank), w: +ot.wins, l: +ot.losses, t: +ot.ties };
  });
  const ro = (await yget(token, `league/${lk}/teams/roster`)).league;
  const owner: Record<string, string> = {};
  for (const t of list(ro[1].teams, "team")) {
    const i = merge(t[0]);
    const pl = t[1]?.roster?.["0"]?.players;
    for (const p of list(pl, "player")) owner[merge(p[0]).player_key] = String(i.team_id);
  }

  // players: top 300 by actual rank + all rostered
  const players: Record<string, any> = {};
  for (let start = 0; start < 300; start += 25) {
    const fc = await yget(token, `league/${lk}/players;status=ALL;sort=AR;start=${start};count=25`);
    list(fc.league[1].players, "player").forEach((p: any, i: number) => {
      const pp = parsePlayer(p); pp.rank = start + i + 1; players[pp.key] = pp;
    });
  }
  for (const k of Object.keys(owner)) if (!players[k]) players[k] = { key: k };
  const keys = Object.keys(players);

  // stats in game context (all stat ids incl. GP/MIN): season, previous season, last month
  const types: [string, string][] = [["cur", "type=season"], ["prev", `type=season;season=${prevSeason}`], ["l30", "type=lastmonth"]];
  for (let i = 0; i < keys.length; i += 25) {
    const chunk = keys.slice(i, i + 25).join(",");
    for (const [tag, q] of types) {
      try {
        const fc = await yget(token, `players;player_keys=${chunk}/stats;${q}`);
        for (const p of list(fc.players, "player")) {
          const pp = parsePlayer(p);
          const tgt = players[pp.key];
          if (!tgt.name) Object.assign(tgt, { ...pp, stats: undefined });
          tgt[tag] = pp.stats ?? {};
        }
      } catch (e) { await log("yahoo-stats", false, `${tag} ${i}: ${e}`); }
    }
  }
  // Liga-Spielplan (wer gegen wen) und laufende Woche
  try { await fetchLeagueWeeks(token, lk); } catch (e) { await log("yahoo-wochen", false, String(e)); }
  const plist = Object.values(players).map((p: any) => ({ ...p, owner: owner[p.key] ?? null }));
  await saveSnap("yahoo", { league_key: lk, season: game.season, my_team_id: MY_TEAM_ID, teams, players: plist });
  // Yahoo-Status in Verletzungsliste
  await upsertInjuries(plist.filter((p: any) => p.status && p.name).map((p: any) => ({
    player_key: "y:" + p.name, name: p.name, nba_team: p.team, status: p.status, detail: p.injury || p.status_full, return_date: null, source: "Yahoo",
  })), "Yahoo");
  return `${plist.length} Spieler, ${teams.length} Teams`;
}

async function fetchLeagueWeeks(token: string, lk: string) {
  const meta = merge((await yget(token, `league/${lk}`)).league);
  const cur = Number(meta.current_week), last = Math.min(Number(meta.end_week) || 22, 19);
  const weeks: any[] = [];
  for (let w = cur; w <= last; w++) {
    const fc = (await yget(token, `league/${lk}/scoreboard;week=${w}`)).league;
    const sb = fc[1]?.scoreboard ?? {};
    const ms = list(sb["0"]?.matchups ?? sb.matchups, "matchup");
    const pairs: string[][] = [], live: Record<string, Record<string, string>> = {};
    let start = "", end = "";
    for (const m of ms) {
      start = m.week_start ?? start; end = m.week_end ?? end;
      const tms = list(m["0"]?.teams ?? m.teams, "team");
      const names: string[] = [];
      for (const t of tms) {
        const info = merge(t[0]); names.push(info.name);
        if (w === cur) { const st: Record<string, string> = {}; for (const x of t[1]?.team_stats?.stats ?? []) st[x.stat.stat_id] = x.stat.value; live[info.name] = st; }
      }
      if (names.length === 2) pairs.push(names);
    }
    weeks.push({ week: w, start, end, pairs, live: w === cur ? live : null });
  }
  await saveSnap("yahoo_weeks", { current: cur, weeks });
}

// ---------- injuries (change tracking) ----------
async function upsertInjuries(rows: any[], source: string) {
  const { data: old } = await db.from("injuries").select("*").eq("source", source);
  const prev = new Map((old ?? []).map((r: any) => [r.player_key, r]));
  const now = new Date().toISOString();
  const seen = new Set<string>();
  const ups = rows.map((r) => {
    seen.add(r.player_key);
    const o: any = prev.get(r.player_key);
    const changed = !o || o.status !== r.status || (o.detail ?? "") !== (r.detail ?? "") || (o.return_date ?? "") !== (r.return_date ?? "");
    return { ...r, first_seen: o?.first_seen ?? now, last_changed: changed ? now : o.last_changed, last_seen: now };
  });
  if (ups.length) await db.from("injuries").upsert(ups);
  // nicht mehr gelistet = gesund zurück
  const gone = (old ?? []).filter((r: any) => !seen.has(r.player_key) && r.status !== "Aktiv");
  for (const g of gone) await db.from("injuries").update({ status: "Aktiv", detail: "nicht mehr auf der Liste", last_changed: now, last_seen: now }).eq("player_key", g.player_key);
}
// ---------- NBA schedule ----------
async function fetchSchedule() {
  const r = await fetch("https://cdn.nba.com/static/json/staticData/scheduleLeagueV2.json", { headers: { "User-Agent": "Mozilla/5.0", Referer: "https://www.nba.com/" } });
  if (!r.ok) throw new Error("NBA-Spielplan " + r.status);
  const j = await r.json();
  const days: Record<string, string[]> = {};
  for (const gd of j.leagueSchedule?.gameDates ?? []) {
    for (const g of gd.games ?? []) {
      if (!g.gameId?.startsWith("002")) continue; // nur Regular Season
      const d = (g.gameDateEst ?? "").slice(0, 10);
      if (!d) continue;
      (days[d] ??= []).push(normTeam(g.awayTeam?.teamTricode), normTeam(g.homeTeam?.teamTricode));
    }
  }
  const po: Record<string, string[]> = {};
  for (const d of Object.keys(days).sort()) if (d >= PO_START && d <= PO_END) po[d] = days[d];
  await saveSnap("schedule", { all: days, playoff_days: po });
  return `${Object.keys(days).length} Spieltage, ${Object.keys(po).length} in den Playoffs`;
}


// ---------- model snapshot in Trade-Labor format ----------
const BASE_TEAMS = ["Team Pi","Moonstone","Bern","WhiteChocolate","Bronny's Daddy","Team Rocket","Black Mamba","Julien's Bold Team","Babo Bereta","Geronimo","Fric’n šaft","Stairway to Devin"];
const ME_IDX = 4;
const r2 = (x: number) => Math.round(x * 100) / 100;
function perGame(st: Record<string, string> | undefined) {
  if (!st) return null;
  const gp = Number(st["0"]);
  if (!gp || !isFinite(gp)) return null;
  const n = (id: string) => Number(st[id]) || 0;
  let fgm = n("4"), fga = n("3"), ftm = n("7"), fta = n("6");
  if (!fga && st["9004003"]) [fgm, fga] = st["9004003"].split("/").map(Number);
  if (!fta && st["9007006"]) [ftm, fta] = st["9007006"].split("/").map(Number);
  const v = [fgm, fga, ftm, fta, n("10"), n("12"), n("15"), n("16"), n("17"), n("18"), n("19")].map((x) => x / gp);
  return { gp, v, min: n("2") / gp };
}
async function buildModel() {
  const { data: rows } = await db.from("snapshots").select("kind,data,fetched_at").in("kind", ["yahoo", "schedule"]);
  const Y: any = rows?.find((r: any) => r.kind === "yahoo")?.data;
  const SC: any = rows?.find((r: any) => r.kind === "schedule")?.data;
  if (!Y || !SC) throw new Error("Yahoo- oder Spielplandaten fehlen noch");
  // Teamreihenfolge stabil halten (Einstellungen im Trade-Labor hängen am Index)
  const TEAMS = [...BASE_TEAMS];
  const idx: Record<string, number> = {};
  const free: number[] = [];
  const byId: Record<string, any> = Object.fromEntries(Y.teams.map((t: any) => [t.id, t]));
  const used = new Set<string>();
  if (byId[MY_TEAM_ID]) { idx[MY_TEAM_ID] = ME_IDX; TEAMS[ME_IDX] = byId[MY_TEAM_ID].name; used.add(MY_TEAM_ID); }
  BASE_TEAMS.forEach((n, i) => {
    if (i === ME_IDX) return;
    const t = Y.teams.find((t: any) => t.name === n && !used.has(t.id));
    if (t) { idx[t.id] = i; used.add(t.id); } else free.push(i);
  });
  for (const t of Y.teams) if (!used.has(t.id)) { const i = free.shift()!; idx[t.id] = i; TEAMS[i] = t.name; used.add(t.id); }
  const STANDINGS: Record<string, string> = {};
  for (const t of [...Y.teams].sort((a: any, b: any) => a.rank - b.rank)) STANDINGS[TEAMS[idx[t.id]]] = `${t.w}-${t.l}${t.t ? "-" + t.t : ""}`;
  const PLAYERS: any[] = [], POS: Record<string, string> = {};
  // Einzelteile für die Projektion auf der Seite: [Spiele, Minuten/Spiel, 11 Werte pro Spiel] für Saison, Vorsaison, 30 Tage
  const COMP: Record<string, any> = {};
  const cp = (x: any) => x ? [x.gp, r2(x.min), ...x.v.map(r2)] : null;
  // Teamspiele bisher (für Ausfallquote / Load Management)
  const todayET = new Date(Date.now() - 2 * 3600e3).toLocaleDateString("sv-SE", { timeZone: "America/New_York" });
  const TGP: Record<string, number> = {};
  for (const d of Object.keys(SC.all)) if (d < todayET) for (const t of SC.all[d]) TGP[t] = (TGP[t] ?? 0) + 1;
  for (const p of Y.players) {
    if (!p.name) continue;
    const parts: [number, any][] = [];
    const c = perGame(p.cur), pv = perGame(p.prev), l = perGame(p.l30);
    if (c) parts.push([0.35 * Math.min(1, c.gp / 25), c]);
    if (pv) parts.push([0.20 * Math.min(1, pv.gp / 40), pv]);
    if (l) parts.push([0.20 * Math.min(1, l.gp / 8), l]);
    const W = parts.reduce((a, x) => a + x[0], 0);
    if (!W) continue;
    const v = Array(11).fill(0);
    for (const [w, x] of parts) x.v.forEach((y: number, i: number) => (v[i] += (w / W) * y));
    const own = p.owner != null && idx[p.owner] !== undefined ? idx[p.owner] : -1;
    PLAYERS.push([p.name, p.team, own, p.status || "", ...v.map(r2), Math.round(c?.min ?? pv?.min ?? 0), Math.round(l?.min ?? c?.min ?? 0), c?.gp ?? 0, pv?.gp ?? 0, TGP[p.team] ?? 0]);
    if (p.pos?.length) POS[p.name] = p.pos.join(",");
    COMP[p.name] = [cp(c), cp(pv), cp(l)];
  }
  const DAYS = SC.playoff_days;
  const GAMES: Record<string, number[]> = {};
  for (const d of Object.keys(DAYS)) {
    const w = d < "2027-03-22" ? 0 : d < "2027-03-29" ? 1 : 2;
    for (const t of DAYS[d]) (GAMES[t] ??= [0, 0, 0])[w]++;
  }
  const now = new Date();
  const ASOF = now.toLocaleString("de-CH", { timeZone: "Europe/Zurich", day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit" });
  await saveSnap("model", { ASOF, TEAMS, STANDINGS, GAMES, PLAYERS, POS, DAYS, COMP, ME: ME_IDX });
  return `${PLAYERS.length} Spieler im Modell`;
}

// ---------- season snapshot: Spieltage + Fantasy-Wochen bis zu den Playoffs ----------
const ymd = (d: Date) => d.toISOString().slice(0, 10);
const addDays = (s: string, n: number) => { const d = new Date(s + "T12:00:00Z"); d.setUTCDate(d.getUTCDate() + n); return ymd(d); };
async function buildSeason() {
  const { data: rows } = await db.from("snapshots").select("kind,data").in("kind", ["schedule", "yahoo_weeks"]);
  const SC: any = rows?.find((r: any) => r.kind === "schedule")?.data;
  const YW: any = rows?.find((r: any) => r.kind === "yahoo_weeks")?.data;
  if (!SC) throw new Error("Spielplan fehlt");
  const today = new Date().toLocaleDateString("sv-SE", { timeZone: "Europe/Zurich" });
  const REGDAYS: Record<string, string[]> = {};
  for (const d of Object.keys(SC.all).sort()) if (d >= addDays(today, -7) && d < PO_START) REGDAYS[d] = SC.all[d];
  let WEEKS: any[] = [];
  let source = "heuristik";
  if (YW?.weeks?.length && YW.weeks.every((w: any) => w.start && w.end)) {
    source = "yahoo";
    WEEKS = YW.weeks.filter((w: any) => w.end >= today).map((w: any) => ({ week: w.week, start: w.start, end: w.end, pairs: w.pairs, live: w.live }));
  } else {
    // Wochen Mo–So rückwärts ab Playoff-Start (Woche 20); die All-Star-Pause wird mit der Folgewoche zusammengelegt
    const mondays: string[] = [];
    for (let m = addDays(PO_START, -7); m >= addDays(today, -6); m = addDays(m, -7)) mondays.unshift(m);
    let gapStart = "", gap = 0, run = 0, runStart = "";
    for (let d = mondays[0]; d < PO_START; d = addDays(d, 1)) {
      if (!SC.all[d]) { if (!run) runStart = d; run++; if (run > gap) { gap = run; gapStart = runStart; } } else run = 0;
    }
    let blocks: string[][] = mondays.map((m) => [m, addDays(m, 6)]);
    if (gap >= 3) {
      const i = blocks.findIndex((b) => gapStart >= b[0] && gapStart <= b[1]);
      if (i >= 0 && i + 1 < blocks.length) blocks = [...blocks.slice(0, i), [blocks[i][0], blocks[i + 1][1]], ...blocks.slice(i + 2)];
    }
    WEEKS = blocks.map((b, i) => ({ week: 20 - blocks.length + i, start: b[0], end: b[1], pairs: null, live: null }));
  }
  await saveSnap("season", { REGDAYS, WEEKS, source, today });
  return `${WEEKS.length} Wochen (${source})`;
}


// ---------- CBS: erwartete Rückkehr ----------
const MON: Record<string, number> = { Jan: 1, Feb: 2, Mar: 3, Apr: 4, May: 5, Jun: 6, Jul: 7, Aug: 8, Sep: 9, Oct: 10, Nov: 11, Dec: 12 };
function cbsDate(txt: string): string | null {
  if (/out for (the )?season/i.test(txt)) return "2027-07-01";
  const m = txt.match(/until at least (?:\w+, )?(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\w* (\d{1,2})/i);
  if (!m) return null;
  const mo = MON[m[1].slice(0, 3)], d = Number(m[2]);
  const now = new Date(), y0 = now.getUTCFullYear();
  let dt = new Date(Date.UTC(y0, mo - 1, d));
  if (dt.getTime() < now.getTime() - 60 * 864e5) dt = new Date(Date.UTC(y0 + 1, mo - 1, d));
  return dt.toISOString().slice(0, 10);
}
async function fetchCBS() {
  const r = await fetch("https://www.cbssports.com/nba/injuries/", { headers: { "User-Agent": "Mozilla/5.0" } });
  if (!r.ok) throw new Error("CBS " + r.status);
  const html = await r.text();
  const strip = (x: string) => x.replace(/<[^>]+>/g, " ").replace(/&amp;/g, "&").replace(/&#39;/g, "'").replace(/\s+/g, " ").trim();
  const rows: any[] = [];
  for (const tr of html.split('<tr class="TableBase-bodyTr').slice(1)) {
    const name = tr.match(/CellPlayerName--long[\s\S]*?<a [^>]*>([^<]+)<\/a>/)?.[1]?.trim();
    const tds = tr.split("<td").slice(1).map((x) => strip("<td" + x.split("</td>")[0]));
    if (!name || tds.length < 5) continue;
    const injury = tds[3], st = tds[4];
    const ofs = /out for (the )?season/i.test(st);
    rows.push({ player_key: "c:" + name, name, nba_team: "", status: ofs ? "OFS" : /out/i.test(st) ? "O" : "GTD", detail: `${injury}: ${st}`, return_date: cbsDate(st), source: "CBS" });
  }
  if (rows.length < 10) throw new Error("CBS: nur " + rows.length + " Zeilen erkannt (Seitenaufbau geändert?)");
  await upsertInjuries(rows, "CBS");
  return `${rows.length} Einträge, ${rows.filter((x) => x.return_date).length} mit Datum`;
}
// ---------- main ----------
Deno.serve(async (req) => {
  const key = req.headers.get("x-cron-key") ?? new URL(req.url).searchParams.get("k");
  if (!key || key !== (await cfg("cron_key"))) return new Response("forbidden", { status: 403 });
  const part = new URL(req.url).searchParams.get("part") ?? "all";
  const jobs: [string, () => Promise<string>][] = [];
  if (part === "all" || part === "public") jobs.push(["Spielplan", fetchSchedule]);
  if (part === "all" || part === "public") jobs.push(["CBS", fetchCBS]);
  if (part === "all" || part === "yahoo") jobs.push(["Yahoo", fetchYahoo]);
  if (part !== "public") jobs.push(["Modell", buildModel]);
  jobs.push(["Saison", buildSeason]);
  const res: Record<string, string> = {};
  for (const [n, f] of jobs) {
    try { res[n] = await f(); await log(n, true, res[n]); }
    catch (e) { res[n] = "FEHLER: " + (e as Error).message; await log(n, false, res[n]); }
  }
  return new Response(JSON.stringify(res), { headers: { "content-type": "application/json" } });
});
