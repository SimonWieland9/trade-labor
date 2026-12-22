// Tägliche Prognose der Seite speichern (eigene Werte, pro Spiel für die nächsten 14 Tage): proj/<Tag>.csv
// node scripts/snapshot.cjs <Tag JJJJ-MM-TT>
const { chromium } = require('playwright'), fs = require('fs');
const tag = process.argv[2];
(async () => {
  const b = await chromium.launch(), p = await b.newPage();
  p.on('pageerror', e => console.log('Seitenfehler', e.message));
  await p.addInitScript(() => localStorage.setItem('trade-labor-team', JSON.stringify("Bronny's Daddy")));
  await p.goto('https://simonwieland9.github.io/trade-labor/?v=' + Date.now());
  await p.waitForFunction(() => window.TL_API && window.PCOMP_RAW && window.PCOMP_RAW.length > 100, null, { timeout: 60000 });
  await p.waitForTimeout(3000);
  const rows = await p.evaluate(() => {
    const K = ['fgm', 'fga', 'ftm', 'fta', 'tpm', 'pts', 'reb', 'ast', 'stl', 'blk', 'to'], A = window.TL_API, out = [];
    for (const q of A.BASE) { const v = A.V[q.n]; if (!v || !v.proj) continue; const s = v.stN || v.st0 || v.st; out.push([q.n, q.t, ...K.map(k => +(+s[k]).toFixed(4))]); }
    return out;
  });
  if (rows.length < 100) throw new Error('nur ' + rows.length + ' Spieler');
  fs.mkdirSync('proj', { recursive: true });
  fs.writeFileSync(`proj/${tag}.csv`, ['name,team,fgm,fga,ftm,fta,tpm,pts,reb,ast,stl,blk,to', ...rows.map(r => r.map(x => typeof x === 'string' && x.includes(',') ? `"${x}"` : x).join(','))].join('\n') + '\n');
  console.log('gespeichert', rows.length);
  await b.close();
})().catch(e => { console.log('FEHLER', e.message); process.exit(1); });
