// Wöchentliche Abrechnung: jede gespeicherte Prognose (proj/<Tag>.csv) gegen die echten Spiele der 7 Tage danach.
// Vergleich: Saisonschnitt bis zum Tag (einfachste Prognose). Fehler = RMSE pro Kategorie / Streuung der Spieler, Mittel über 9 Kategorien.
// Schreibt proj/eval.json, das die Seite unter "Daten & Tipps" zeigt. Nur eigene Werte.
const fs = require('fs');
const SB = 'https://halkucubhnaesmfhcmxv.supabase.co', PK = 'sb_publishable_grsPpMeqmhsHTsW7zApCyA_AHE9Yi7y';
const K = ['fgm', 'fga', 'ftm', 'fta', 'tpm', 'pts', 'reb', 'ast', 'stl', 'blk', 'to'], C = ['fg', 'ft', 'tpm', 'pts', 'reb', 'ast', 'stl', 'blk', 'to'];
const nk = n => String(n).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[.'’,-]/g, '').replace(/\b(jr|sr|ii|iii|iv)\b/g, '').replace(/\s+/g, ' ').trim();
const addD = (d, n) => { const x = new Date(d + 'T12:00:00Z'); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };
async function logs() {
  const out = []; for (let o = 0; ; o += 1000) {
    const r = await fetch(`${SB}/rest/v1/gamelogs?select=name,game_date,min,fgm,fga,ftm,fta,tpm,pts,reb,ast,stl,blk,tov&min=gt.0&order=game_date,name&limit=1000&offset=${o}`, { headers: { apikey: PK } });
    const j = await r.json(); if (!Array.isArray(j)) throw new Error('gamelogs ' + JSON.stringify(j).slice(0, 200)); out.push(...j); if (j.length < 1000) break;
  } return out.map(x => ({ ...x, k: nk(x.name), to: x.tov }));
}
function csv(f) { const [h, ...L] = fs.readFileSync(f, 'utf8').trim().split('\n'); const H = h.split(','); return L.map(l => { const v = l.match(/("[^"]*"|[^,]+)/g).map(s => s.replace(/^"|"$/g, '')); const o = {}; H.forEach((k, i) => o[k] = i < 2 ? v[i] : +v[i]); return o; }); }
const mean = (a) => a.reduce((s, x) => s + x, 0) / a.length;
(async () => {
  const G = await logs(), ende = G.reduce((m, x) => x.game_date > m ? x.game_date : m, '');
  const files = fs.readdirSync('proj').filter(f => /^\d{4}-\d\d-\d\d\.csv$/.test(f)).sort(), res = [];
  for (const f of files) {
    const tag = f.slice(0, 10), bis = addD(tag, 6); if (bis > ende) continue;
    const P = new Map(csv('proj/' + f).map(x => [nk(x.name), x]));
    const agg = (rows) => { const m = new Map(); for (const x of rows) { const a = m.get(x.k) || { n: 0 }; a.n++; for (const k of K) a[k] = (a[k] || 0) + (x[k] || 0); m.set(x.k, a); } for (const a of m.values()) for (const k of K) a[k] /= a.n; return m; };
    const Y = agg(G.filter(x => x.game_date >= tag && x.game_date <= bis)), S = agg(G.filter(x => x.game_date < tag));
    const ids = [...Y.keys()].filter(k => Y.get(k).n >= 2 && P.has(k) && S.has(k) && S.get(k).n >= 5);
    if (ids.length < 50) continue;
    const ys = ids.map(k => Y.get(k)), lf = ys.reduce((s, y) => s + y.fgm, 0) / ys.reduce((s, y) => s + y.fga, 0), lt = ys.reduce((s, y) => s + y.ftm, 0) / ys.reduce((s, y) => s + y.fta, 0);
    const kat = (x) => ({ fg: x.fgm - lf * x.fga, ft: x.ftm - lt * x.fta, tpm: x.tpm, pts: x.pts, reb: x.reb, ast: x.ast, stl: x.stl, blk: x.blk, to: x.to });
    const Yk = ys.map(kat), sd = Object.fromEntries(C.map(c => { const v = Yk.map(y => y[c]), m = mean(v); return [c, Math.sqrt(mean(v.map(x => (x - m) ** 2))) || 1]; }));
    const err = (src) => { const Xk = ids.map(k => kat(src.get(k))), o = {}; for (const c of C) o[c] = Math.sqrt(mean(Xk.map((x, i) => ((x[c] - Yk[i][c]) / sd[c]) ** 2))); o.gesamt = mean(C.map(c => o[c])); return o; };
    const em = err(P), es = err(S);
    res.push({ tag, bis, spieler: ids.length, modell: em, saisonschnitt: es, besser: +(100 * (1 - em.gesamt / es.gesamt)).toFixed(1) });
  }
  fs.writeFileSync('proj/eval.json', JSON.stringify({ stand: new Date().toISOString(), daten_bis: ende, wochen: res }, null, 1));
  console.log(res.map(r => `${r.tag}: ${r.spieler} Spieler, Modell ${r.modell.gesamt.toFixed(3)} vs Saisonschnitt ${r.saisonschnitt.gesamt.toFixed(3)} (${r.besser} % besser)`).join('\n') || 'noch keine abgeschlossene Woche');
})().catch(e => { console.log('FEHLER', e.message); process.exit(1); });
