# WhatsApp-Bridge

Lokaler Mitlese-Dienst für Michas Mac: verbindet sich als verknüpftes Gerät
(Baileys) mit Michas privatem WhatsApp, filtert eingehende Nachrichten gegen
eine **Whitelist** und speichert Text + Metadaten in SQLite. Konsumiert wird
das vom Standup-Skill in TheBrain2 (Task-/Doku-Extraktion). Seit #312 gibt es
zusätzlich einen **Outbox-Send-Kanal** — Default AUS, siehe unten.

Spec: `docs/superpowers/specs/2026-07-08-whatsapp-bridge-design.md`
Spec Send-Kanal: `docs/superpowers/specs/2026-07-30-outbox-send-channel-design.md`

## Leitplanken (nicht verhandelbar)

- **Senden nur explizit freigegeben:** Der Empfangsteil ist read-only. Der
  Outbox-Send-Kanal (#312) sendet NIE autonom — nur manuell abgelegte,
  einzeln freigegebene Nachrichten, doppelt abgesichert (Whitelist +
  Feature-Flag, Default AUS/Dry-Run). Details unten. Einzige Ausnahme ist der
  App-Eingang (#1714, Default AUS): Apps dürfen dort Aufträge ablegen, aber
  nur an die Empfänger aus `appInboxAllowedJids`.
- **Whitelist-Default leer:** Ohne Eintrag in `config/chats.json` wird NICHTS
  gespeichert (Empfang) bzw. gesendet (Outbox). Nachrichten/Ziele außerhalb
  der Whitelist werden verworfen, nie persistiert/gesendet.
- **Keine Medien-Downloads:** nur der Typ (`image`/`video`/`audio`/`document`)
  wird vermerkt.
- **Daten bleiben lokal:** `data/` (Auth-State, DB, Logs, Status, Outbox) und
  die echten `config/chats.json` und `config/app-inbox.json` sind gitignored. Chat-Rohinhalte gehen nie
  ins Wiki, nie in Deploy-Repos, nie auf einen Server mit Angriffsfläche nach
  außen (App-Server, pm2, `/opt`). **Präzisierung (seit #674, 18.09.2026):**
  erlaubte Ausnahme ist ausschließlich der **Claude-Arbeitsplatz auf labs**
  (`labs.remoterepublic.com`, eigener Unix-User `claude`, Home 700, kein
  sudo, kein öffentlich erreichbarer Dienst) — ein Trusted Endpoint wie
  Michas Laptop, kein App-Server. Begründung/Kernschutz:
  `wiki/prozesse/Server-App anbinden.md` (TheBrain2), Abschnitt
  „Claude-Arbeitsplatz auf labs"; Betrieb dort: `systemd/README.md`.
  Chat-Rohinhalte tragen auf labs dasselbe Risikoprofil wie `wiki/privat/`
  (Entscheid Micha, 17.09.2026).
- ToS-Hinweis: Linked-Device-Automation verstößt formal gegen WhatsApp-ToS
  (Risiko dokumentiert und akzeptiert, siehe Spec).

## Setup

1. `npm install`
2. `npm run dev` — QR-Code erscheint im Terminal. Mit dem Handy scannen:
   WhatsApp → Einstellungen → **Verknüpfte Geräte** → Gerät hinzufügen.
3. `npm run chats` — listet verfügbare Chats (`JID | Name`). Direkt nach dem
   Pairing ausführen, dann liefert der History-Sync auch Einzelchats.
4. Gewünschte Chats in `config/chats.json` eintragen (Vorlage:
   `config/chats.example.json`):
   ```json
   [{ "jid": "4917…@s.whatsapp.net", "name": "Wanja" }]
   ```
5. `scripts/install-launchd.sh` — installiert den launchd-Agent
   (Start bei Login, Restart bei Crash).

## Betrieb

- `npm run status` — Verbindungszustand + letzte gespeicherte Nachricht.
- Log: `data/bridge.log` (launchd leitet stdout/stderr dorthin um).
- DB: `data/messages.db`, Tabelle `messages`
  (`id, chat_jid, chat_name, sender, sender_name, timestamp, text, media_type`).
- Status-Datei: `data/status.json` (`connected`, `detail`, `updatedAt`) —
  liest u. a. das Standup-Skill („Bridge offline, bitte neu pairen“).
- Whitelist geändert? Bridge neu starten
  (`launchctl kickstart -k gui/$UID/com.micha.whatsapp-bridge`), die
  Whitelist wird beim Start geladen.
- **PN↔LID-Mapping (#532):** manche Kontakte sind bei WhatsApp nur noch per
  LID adressierbar, nicht mehr per Telefonnummer (Baileys v7). Beim Start
  löst die Bridge für alle Whitelist-Telefonnummern per `sock.onWhatsApp`
  die LID auf (Log-Zeile pro Kontakt) und lernt zusätzlich aus eingehenden
  `@lid`-Nachrichten, die `remoteJidAlt` mitliefern. Persistiert in
  `data/lid-map.json` (gitignored wie der Rest von `data/`). Sende- und
  Empfangsweg nutzen das Mapping als Fallback — Details: `src/jid-resolver.ts`,
  `src/lid-map.ts`, `src/pipeline.ts`.

## Outbox-Send-Kanal (#312, Default AUS)

Reiner Ausführungskanal für manuell freigegebene Nachrichten — kein
autonomes Senden, keine KI-gesteuerte Auswahl. Details, Fehlerfälle,
Aktivierungsschritte: `docs/superpowers/specs/2026-07-30-outbox-send-channel-design.md`.

Kurzfassung:

1. `{ "chatJid": "…@s.whatsapp.net", "text": "…" }` als Datei in
   `data/outbox/` ablegen (nur Whitelist-JIDs erlaubt, sonst `rejected`).
2. Solange `config/send.json` → `{"enabled": false}` (Default): **Dry-Run** —
   nichts wird gesendet, nur geloggt/verschoben nach `data/outbox/done/`.
3. Erst `config/send.json` → `{"enabled": true}` schaltet echten Versand
   scharf. Kein Bridge-Neustart nötig (wird pro Poll-Tick neu gelesen).
4. Ergebnis je Datei: eine Zeile in `data/sent.log`
   (`<Timestamp> | <chatJid> | sent|dry-run|failed|rejected`).

`data/outbox` muss ein **echter Ordner** sein. Ist es ein Symlink, bricht die
Bridge beim Start mit klarer Meldung ab (`data/bridge.log`, `npm run status`).

## App-Eingang (#1714, Default AUS)

Zweiter, getrennter Ordner für Aufträge von Apps. Er gehört einem fremden User
und gilt deshalb als nicht vertrauenswürdig. Einschalten: `config/app-inbox.json`
anlegen (gitignored, Vorlage `config/app-inbox.example.json`), Bridge neu starten.

- `appInboxDir`: absoluter Pfad, außerhalb von `data/`. Die App legt dort
  `{ "chatJid": "…", "text": "…" }` als `*.json` ab (erst `.tmp`, dann rename).
  Die Bridge braucht Leserecht auf die Dateien und Schreibrecht auf den Ordner.
- `appInboxAllowedJids`: erlaubte Empfänger. Zusätzlich gelten Whitelist und
  Feature-Flag wie im eigenen Briefkasten.
- Fehlt die Datei oder ist sie ungültig, bleibt der App-Eingang aus (Logzeile
  beim Start), der eigene Briefkasten läuft weiter.
- Gelesen werden nur reguläre `*.json`-Dateien bis 16 KB, höchstens fünf je
  Durchlauf. Symlinks und Unterordner werden übersprungen und protokolliert.
- Text höchstens zwei Sätze und 250 Zeichen, wie bei `tools/wa-send.sh`.
- Im App-Ordner wird nur gelesen und gelöscht. Das Ergebnis steht als neue Datei
  `app-<Zeit>-<Zufall>-<Name>.json` mit `ergebnis` und `grund` in
  `data/outbox/done/` bzw. `failed/`, in `data/sent.log` als `app:<chatJid>`.

## Re-Pairing (nach loggedOut)

Meldet `npm run status` „loggedOut — bitte neu pairen“:

1. Agent stoppen: `launchctl unload ~/Library/LaunchAgents/com.micha.whatsapp-bridge.plist`
2. `npm run dev` → QR neu scannen
3. Agent wieder laden: `launchctl load ~/Library/LaunchAgents/com.micha.whatsapp-bridge.plist`

## Entwicklung

- Tests: `npm test` (vitest — Whitelist, Storage, Mapping, Status, Outbox)
- Typecheck: `npm run build` (tsc --noEmit)
- Architektur: `src/pipeline.ts` (purer Filter/Mapper, Empfang) · `src/outbox.ts`
  (purer Entscheidungs-Layer, Versand) · `src/storage.ts` (SQLite) ·
  `src/outbox-watcher.ts` (Outbox-Polling, Laufzeit) · `src/app-inbox.ts`
  (App-Eingang, fremd beschreibbarer Ordner) · `src/bridge.ts`
  (Baileys-Runtime, verdrahtet beides) · `src/cli-*.ts` (CLIs)
