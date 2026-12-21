# Trade-Labor

Werkzeug für die Yahoo-Fantasy-Liga (H2H 9 Kategorien): Playoff-Matchups, Tradevorschläge, Streaming-Plan, Verletzungen.

- Seite: `index.html` (läuft als GitHub Pages). Team oben auswählen; Einstellungen bleiben im eigenen Browser.
- Daten: werden alle 3 Stunden von einer Supabase-Funktion (`supabase/fetch-data.ts`) aus Yahoo und dem NBA-Spielplan geholt. Die Seite liest sie mit dem öffentlichen Nur-Lese-Schlüssel. `data.js`/`data2.js` sind der Ersatzstand, falls keine Verbindung besteht.
- Auf dem Handy: in Safari „Teilen“ → „Zum Home-Bildschirm“.
