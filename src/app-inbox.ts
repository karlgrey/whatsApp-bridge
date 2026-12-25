/**
 * App-Eingang (#1714): Aufträge von Apps aus einem Ordner, den ein fremder
 * User beschreiben (und damit jederzeit umbauen) kann. Deshalb gilt hier,
 * anders als im eigenen Briefkasten (outbox-watcher.ts):
 *
 * - Nur reguläre `*.json`-Dateien bis 16 KB direkt im Ordner. Symlinks und
 *   Unterordner werden übersprungen und protokolliert, nie angefasst.
 * - Im App-Ordner wird nur gelesen und gelöscht (`unlink`), nie umbenannt,
 *   verschoben oder angelegt.
 * - Alles Geschriebene liegt im eigenen Briefkasten: Claim in `.processing/`
 *   (Crash-Schutz über recoverOrphans), Ergebnis als neue Datei in `done/`
 *   bzw. `failed/`, unter selbst gebildetem Namen.
 * - Gesendet wird erst, wenn die Quelle gelöscht ist (kein Doppelversand).
 */
import { randomUUID } from 'node:crypto';
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { loadWhitelist, loadSendConfig, type AppInboxConfig } from './config.js';
import { decideAppInboxAction, type OutboxDecision, type SentLogResult } from './outbox.js';
import { ensureDirs, logResult, resolveDirs, type OutboxWatcherOptions } from './outbox-watcher.js';

export const APP_INBOX_MAX_BYTES = 16 * 1024;
/** Höchstzahl Aufträge je Tick, damit ein voller App-Eingang den eigenen Briefkasten nicht aufhält. */
export const APP_INBOX_MAX_PER_TICK = 5;
/** Höchstzahl neuer Hinweiszeilen je Tick, damit der App-Ordner das Log nicht fluten kann. */
const MAX_NOTICES_PER_TICK = 20;

/** Merkt sich die Hinweise des letzten Ticks, damit ein liegender Symlink nicht alle 5 s geloggt wird. */
export interface AppInboxState {
  lastNotices: Set<string>;
}

export function createAppInboxState(): AppInboxState {
  return { lastNotices: new Set() };
}

export interface AppInboxOptions extends OutboxWatcherOptions, AppInboxConfig {
  state?: AppInboxState;
}

const errCode = (err: unknown): string => (err as NodeJS.ErrnoException).code ?? 'unbekannter Fehler';

/** Dateinamen stammen vom fremden User: für Log und eigene Dateinamen auf harmlose Zeichen kürzen. */
const safeName = (name: string): string => name.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 80);

/**
 * Öffnet den App-Ordner ohne Symlink-Folgen und liefert einen Pfad, der an
 * genau diesem Ordner hängt. Unter Linux läuft er über den offenen Deskriptor:
 * Tauscht der fremde User den Ordner während des Ticks gegen einen Symlink,
 * bleiben Lesen und Löschen trotzdem im ursprünglichen Ordner. Ohne /proc
 * (macOS, nur Entwicklung) bleibt es beim normalen Pfad.
 */
function openInboxDir(dir: string): { fd: number; base: string } {
  const fd = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  const pinned = `/proc/self/fd/${fd}`;
  return { fd, base: existsSync(pinned) ? pinned : dir };
}

/** Liest eine Datei über O_NOFOLLOW; `null` = größer als erlaubt. Wirft bei Symlink/Sonderdatei. */
function readRegularFile(file: string): string | null {
  // O_NONBLOCK: ein nach dem lstat untergeschobenes FIFO darf den Prozess nicht anhalten.
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!fstatSync(fd).isFile()) throw Object.assign(new Error('keine reguläre Datei'), { code: 'keine reguläre Datei' });
    const buffer = Buffer.alloc(APP_INBOX_MAX_BYTES + 1);
    let length = 0;
    while (length < buffer.length) {
      const n = readSync(fd, buffer, length, buffer.length - length, null);
      if (n === 0) break;
      length += n;
    }
    return length > APP_INBOX_MAX_BYTES ? null : buffer.toString('utf8', 0, length);
  } finally {
    closeSync(fd);
  }
}

/** Ein Durchlauf über den App-Eingang. */
export async function processAppInboxOnce(opts: AppInboxOptions): Promise<void> {
  const log = opts.log ?? (() => {});
  const state = opts.state ?? createAppInboxState();
  const notices = new Set<string>();

  let inbox: { fd: number; base: string } | null = null;
  try {
    try {
      inbox = openInboxDir(opts.appInboxDir);
    } catch (err) {
      notices.add(`Ordner nicht lesbar oder kein echter Ordner (${errCode(err)}), übersprungen.`);
      return;
    }
    await processEntries(inbox.base, opts, log, (msg) => notices.add(msg));
  } finally {
    if (inbox) closeSync(inbox.fd);
    const fresh = [...notices].filter((n) => !state.lastNotices.has(n));
    for (const notice of fresh.slice(0, MAX_NOTICES_PER_TICK)) log(`App-Eingang: ${notice}`);
    if (fresh.length > MAX_NOTICES_PER_TICK) {
      log(`App-Eingang: ${fresh.length - MAX_NOTICES_PER_TICK} weitere Hinweise unterdrückt.`);
    }
    state.lastNotices = notices;
  }
}

async function processEntries(
  base: string,
  opts: AppInboxOptions,
  log: (msg: string) => void,
  notice: (msg: string) => void,
): Promise<void> {
  const files: string[] = [];
  for (const name of readdirSync(base).sort()) {
    const stat = lstatSync(path.join(base, name), { throwIfNoEntry: false });
    if (!stat) continue;
    if (stat.isSymbolicLink()) notice(`${safeName(name)} ist ein Symlink, übersprungen.`);
    else if (stat.isDirectory()) notice(`${safeName(name)} ist ein Unterordner, übersprungen.`);
    else if (!stat.isFile()) notice(`${safeName(name)} ist keine reguläre Datei, übersprungen.`);
    else if (name.endsWith('.json')) files.push(name);
  }
  if (files.length === 0) return;

  const dirs = resolveDirs(opts);
  ensureDirs(dirs);
  const whitelist = (opts.loadWhitelistFn ?? loadWhitelist)();
  const sendConfig = (opts.loadSendConfigFn ?? loadSendConfig)();

  let processed = 0;
  for (const fileName of files) {
    if (processed >= APP_INBOX_MAX_PER_TICK) break;
    const source = path.join(base, fileName);
    const shownName = safeName(fileName);

    let content: string | null;
    try {
      content = readRegularFile(source);
    } catch (err) {
      notice(`${shownName} nicht lesbar (${errCode(err)}), übersprungen.`);
      continue;
    }

    const decision = decide(content, opts, whitelist, sendConfig);
    const record = {
      quelle: 'app-inbox',
      datei: shownName,
      chatJid: decision.entry.chatJid,
      text: decision.entry.text,
    };
    const ownName = `app-${Date.now()}-${randomUUID().slice(0, 8)}-${shownName.replace(/\.json$/, '')}.json`;
    const claim = path.join(dirs.processingDir, ownName);
    writeFileSync(claim, JSON.stringify(record), { flag: 'wx' });
    try {
      unlinkSync(source);
    } catch (err) {
      // Quelle nicht entfernbar: nichts senden, sonst ginge der Auftrag jeden Tick erneut raus.
      rmSync(claim, { force: true });
      notice(`${shownName} nicht löschbar (${errCode(err)}), nicht verarbeitet.`);
      continue;
    }
    processed += 1;

    let result: SentLogResult;
    let detail: string | undefined;
    if (decision.action === 'reject') {
      result = 'rejected';
      detail = decision.reason;
    } else if (decision.action === 'dry-run') {
      result = 'dry-run';
    } else {
      try {
        await opts.sendFn(decision.entry.chatJid, decision.entry.text);
        result = 'sent';
      } catch (err) {
        result = 'failed';
        detail = String(err);
      }
    }

    const targetDir = result === 'sent' || result === 'dry-run' ? dirs.doneDir : dirs.failedDir;
    writeFileSync(
      path.join(targetDir, ownName),
      `${JSON.stringify({ ...record, ergebnis: result, grund: detail, zeit: new Date().toISOString() }, null, 2)}\n`,
      { flag: 'wx' },
    );
    rmSync(claim, { force: true });
    // „app:" vor der JID: wa-send.sh/push-micha-wa.sh lesen die letzte Zeile
    // „| <jid> |" als IHR Ergebnis und dürfen App-Zeilen nicht verwechseln.
    logResult(
      dirs.sentLogFile,
      { chatJid: `app:${decision.entry.chatJid}`, text: decision.entry.text },
      result,
      detail,
      log,
      ownName,
    );
  }
}

function decide(
  content: string | null,
  opts: AppInboxOptions,
  whitelist: Map<string, string>,
  sendConfig: { enabled: boolean },
): OutboxDecision {
  const reject = (reason: string, text: string): OutboxDecision => ({
    action: 'reject',
    reason,
    entry: { chatJid: 'unbekannt', text },
  });
  if (content === null) return reject(`Datei größer als ${APP_INBOX_MAX_BYTES} Bytes`, '');
  let raw: unknown;
  try {
    raw = JSON.parse(content);
  } catch {
    // Ohne Parser-Meldung: sie zitiert den fremden Inhalt samt Zeilenumbrüchen ins Log.
    return reject('ungültiges JSON', content);
  }
  return decideAppInboxAction(raw, opts.appInboxAllowedJids, whitelist, sendConfig);
}
