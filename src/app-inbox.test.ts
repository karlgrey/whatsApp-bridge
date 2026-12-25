import { describe, it, expect, vi } from 'vitest';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { APP_INBOX_MAX_BYTES, APP_INBOX_MAX_PER_TICK, createAppInboxState, processAppInboxOnce } from './app-inbox.js';
import { recoverOrphans } from './outbox-watcher.js';

const WANJA = '4917xxx@s.whatsapp.net';
const MICHA = '4916xxx@s.whatsapp.net';
const whitelist = new Map([[WANJA, 'Wanja'], [MICHA, 'Micha']]);

function setup(sendFn = vi.fn().mockResolvedValue(undefined)) {
  const root = mkdtempSync(path.join(tmpdir(), 'wab-app-'));
  const own = path.join(root, 'bridge', 'outbox');
  const inbox = path.join(root, 'app', 'wa-outbox');
  const outside = path.join(root, 'claude');
  mkdirSync(inbox, { recursive: true });
  mkdirSync(outside);
  const logs: string[] = [];
  const opts = {
    outboxDir: own,
    doneDir: path.join(own, 'done'),
    failedDir: path.join(own, 'failed'),
    processingDir: path.join(own, '.processing'),
    sentLogFile: path.join(root, 'bridge', 'sent.log'),
    appInboxDir: inbox,
    appInboxAllowedJids: new Set([WANJA]),
    sendFn,
    loadWhitelistFn: () => whitelist,
    loadSendConfigFn: () => ({ enabled: true }),
    log: (msg: string) => void logs.push(msg),
    state: createAppInboxState(),
  };
  const put = (name: string, entry: unknown) =>
    writeFileSync(path.join(inbox, name), typeof entry === 'string' ? entry : JSON.stringify(entry));
  const list = (dir: string) => (existsSync(dir) ? readdirSync(dir) : []);
  const results = (dir: string) => list(dir).map((f) => JSON.parse(readFileSync(path.join(dir, f), 'utf8')));
  return { root, inbox, outside, opts, sendFn, logs, put, list, results };
}

describe('processAppInboxOnce (#1714)', () => {
  it('Auftrag an Wanja: gesendet, Quelle gelöscht, Ergebnis im eigenen done/', async () => {
    const t = setup();
    t.put('1790000000-guesty-app-234115ad.json', { chatJid: WANJA, text: 'Farmhouse: neu 01.–03.12. Micha' });

    await processAppInboxOnce(t.opts);

    expect(t.sendFn).toHaveBeenCalledExactlyOnceWith(WANJA, 'Farmhouse: neu 01.–03.12. Micha');
    expect(t.list(t.inbox)).toEqual([]);
    expect(t.list(t.opts.processingDir)).toEqual([]);
    expect(t.results(t.opts.doneDir)).toMatchObject([
      { quelle: 'app-inbox', datei: '1790000000-guesty-app-234115ad.json', chatJid: WANJA, ergebnis: 'sent' },
    ]);
    // „app:"-Kennung: push-micha-wa.sh/wa-send.sh suchen nach „| <jid> |".
    const log = readFileSync(t.opts.sentLogFile, 'utf8');
    expect(log).toMatch(/\| app:4917xxx@s\.whatsapp\.net \| sent\n$/);
    expect(log).not.toContain(`| ${WANJA} |`);
  });

  it('nicht erlaubte Nummer (auch wenn auf der Whitelist): abgelehnt, Eintrag mit Grund in failed/', async () => {
    const t = setup();
    t.put('a.json', { chatJid: MICHA, text: 'Hallo' });
    await processAppInboxOnce(t.opts);
    expect(t.sendFn).not.toHaveBeenCalled();
    expect(t.list(t.inbox)).toEqual([]);
    expect(t.results(t.opts.failedDir)).toMatchObject([
      { chatJid: MICHA, text: 'Hallo', ergebnis: 'rejected', grund: expect.stringMatching(/nicht erlaubt/) },
    ]);
  });

  it('Symlink auf eine Datei außerhalb: nicht gelesen, nicht verschoben, Ziel unverändert', async () => {
    const t = setup();
    const target = path.join(t.outside, 'settings.json');
    const content = JSON.stringify({ chatJid: WANJA, text: 'geheim' });
    writeFileSync(target, content);
    symlinkSync(target, path.join(t.inbox, 'a.json'));

    await processAppInboxOnce(t.opts);
    await processAppInboxOnce(t.opts);

    expect(t.sendFn).not.toHaveBeenCalled();
    expect(readFileSync(target, 'utf8')).toBe(content);
    expect(t.list(t.inbox)).toEqual(['a.json']);
    expect(t.list(t.opts.doneDir)).toEqual([]);
    expect(t.list(t.opts.failedDir)).toEqual([]);
    expect(t.logs).toEqual(['App-Eingang: a.json ist ein Symlink, übersprungen.']); // nur einmal
  });

  it('done/failed/.processing im App-Eingang durch Symlinks ersetzt: keine Datei landet am Ziel', async () => {
    const t = setup();
    for (const name of ['done', 'failed', '.processing']) symlinkSync(t.outside, path.join(t.inbox, name));
    t.put('ok.json', { chatJid: WANJA, text: 'Hallo' });
    t.put('nein.json', { chatJid: MICHA, text: 'Hallo' });
    t.put('kaputt.json', '{');

    await processAppInboxOnce(t.opts);

    expect(t.list(t.outside)).toEqual([]);
    expect(t.list(t.opts.doneDir)).toHaveLength(1);
    expect(t.list(t.opts.failedDir)).toHaveLength(2);
  });

  it('App-Ordner selbst durch einen Symlink ersetzt: nichts gelesen, nichts gelöscht', async () => {
    const t = setup();
    writeFileSync(path.join(t.outside, 'package.json'), JSON.stringify({ chatJid: WANJA, text: 'Hallo' }));
    renameSync(t.inbox, `${t.inbox}-alt`);
    symlinkSync(t.outside, t.inbox);
    await processAppInboxOnce(t.opts);
    expect(t.sendFn).not.toHaveBeenCalled();
    expect(t.list(t.outside)).toEqual(['package.json']);
    expect(t.logs).toHaveLength(1);
  });

  // Schutz über /proc/self/fd, das es nur unter Linux (Zielsystem) gibt.
  it.runIf(process.platform === 'linux')('App-Ordner während des Ticks getauscht: Löschen bleibt im alten Ordner', async () => {
    const t = setup();
    const entry = { chatJid: WANJA, text: 'Hallo' };
    t.put('a.json', entry);
    t.put('b.json', entry);
    writeFileSync(path.join(t.outside, 'b.json'), JSON.stringify(entry));
    t.sendFn.mockImplementationOnce(async () => {
      renameSync(t.inbox, `${t.inbox}-alt`);
      symlinkSync(t.outside, t.inbox);
    });
    await processAppInboxOnce(t.opts);
    expect(t.list(t.outside)).toEqual(['b.json']);
    expect(t.list(`${t.inbox}-alt`)).toEqual([]);
  });

  it('Unterordner und andere Endungen bleiben liegen, Unterordner werden protokolliert', async () => {
    const t = setup();
    mkdirSync(path.join(t.inbox, 'ordner.json'));
    t.put('halb.json.tmp', '{');
    await processAppInboxOnce(t.opts);
    expect(t.list(t.inbox).sort()).toEqual(['halb.json.tmp', 'ordner.json']);
    expect(t.logs).toEqual(['App-Eingang: ordner.json ist ein Unterordner, übersprungen.']);
  });

  it('Größe: 16 KB werden gelesen, ein Byte mehr wird abgelehnt', async () => {
    const t = setup();
    const base = JSON.stringify({ chatJid: WANJA, text: 'Hallo' });
    t.put('a.json', base.padEnd(APP_INBOX_MAX_BYTES, ' '));
    t.put('b.json', base.padEnd(APP_INBOX_MAX_BYTES + 1, ' '));
    await processAppInboxOnce(t.opts);
    expect(t.sendFn).toHaveBeenCalledTimes(1);
    expect(t.results(t.opts.failedDir)).toMatchObject([{ datei: 'b.json', grund: expect.stringMatching(/größer als/) }]);
    expect(t.list(t.inbox)).toEqual([]);
  });

  it('Quelle nicht löschbar: nichts gesendet, kein Claim bleibt liegen', async () => {
    const t = setup();
    t.put('a.json', { chatJid: WANJA, text: 'Hallo' });
    chmodSync(t.inbox, 0o555);
    try {
      await processAppInboxOnce(t.opts);
    } finally {
      chmodSync(t.inbox, 0o755);
    }
    expect(t.sendFn).not.toHaveBeenCalled();
    expect(t.list(t.opts.processingDir)).toEqual([]);
    expect(t.logs[0]).toMatch(/nicht löschbar/);
  });

  it('Versand scheitert: failed/ mit Grund, kein erneuter Versuch', async () => {
    const t = setup(vi.fn().mockRejectedValue(new Error('Timeout')));
    t.put('a.json', { chatJid: WANJA, text: 'Hallo' });
    await processAppInboxOnce(t.opts);
    await processAppInboxOnce(t.opts);
    expect(t.sendFn).toHaveBeenCalledTimes(1);
    expect(t.results(t.opts.failedDir)).toMatchObject([{ ergebnis: 'failed', grund: 'Error: Timeout' }]);
  });

  it('Absturz während des Versands: Crash-Rest landet in failed/, sent.log-Zeile trägt „app:", kein zweiter Versand', async () => {
    // Versand hängt für immer: Zustand wie nach einem Absturz zwischen unlink und Ergebnis.
    const t = setup(vi.fn(() => new Promise<void>(() => {})));
    t.put('a.json', { chatJid: WANJA, text: 'Hallo' });
    void processAppInboxOnce(t.opts);
    expect(t.sendFn).toHaveBeenCalledTimes(1);
    expect(t.list(t.inbox)).toEqual([]);
    expect(t.list(t.opts.processingDir)).toHaveLength(1);

    recoverOrphans(t.opts); // Neustart des Watchers
    await processAppInboxOnce({ ...t.opts, state: createAppInboxState() });

    expect(t.sendFn).toHaveBeenCalledTimes(1);
    expect(t.list(t.opts.processingDir)).toEqual([]);
    expect(t.results(t.opts.failedDir)).toMatchObject([{ quelle: 'app-inbox', chatJid: WANJA, text: 'Hallo' }]);
    const log = readFileSync(t.opts.sentLogFile, 'utf8');
    expect(log).toMatch(/\| app:4917xxx@s\.whatsapp\.net \| rejected \| unklarer Zustand/);
    expect(log).not.toContain(`| ${WANJA} |`);
  });

  it('Dry-Run bei ausgeschaltetem Feature-Flag', async () => {
    const t = setup();
    t.put('a.json', { chatJid: WANJA, text: 'Hallo' });
    await processAppInboxOnce({ ...t.opts, loadSendConfigFn: () => ({ enabled: false }) });
    expect(t.sendFn).not.toHaveBeenCalled();
    expect(t.results(t.opts.doneDir)).toMatchObject([{ ergebnis: 'dry-run' }]);
  });

  it('Zeilenumbrüche aus Dateiname, JID und Inhalt erzeugen keine zusätzlichen Logzeilen', async () => {
    const t = setup();
    t.put(`x\n| ${MICHA} | sent.json`, { chatJid: `y\n| ${MICHA} | sent`, text: 'Hallo' });
    t.put('z.json', `\n| ${MICHA} | sent`);
    await processAppInboxOnce(t.opts);
    const log = readFileSync(t.opts.sentLogFile, 'utf8');
    expect(log.trimEnd().split('\n')).toHaveLength(2);
    expect(log).not.toContain(`| ${MICHA} |`);
    expect(t.logs.join('')).not.toContain('\n');
  });

  it(`höchstens ${APP_INBOX_MAX_PER_TICK} Aufträge je Tick, der Rest im nächsten`, async () => {
    const t = setup();
    for (let i = 0; i <= APP_INBOX_MAX_PER_TICK; i++) t.put(`${i}.json`, { chatJid: WANJA, text: `Nr ${i}` });
    await processAppInboxOnce(t.opts);
    expect(t.sendFn).toHaveBeenCalledTimes(APP_INBOX_MAX_PER_TICK);
    await processAppInboxOnce(t.opts);
    expect(t.sendFn).toHaveBeenCalledTimes(APP_INBOX_MAX_PER_TICK + 1);
  });

  it('App-Ordner fehlt: eine Hinweiszeile, kein Fehler, nichts angelegt', async () => {
    const t = setup();
    const missing = path.join(t.root, 'fehlt');
    await processAppInboxOnce({ ...t.opts, appInboxDir: missing });
    await processAppInboxOnce({ ...t.opts, appInboxDir: missing });
    expect(t.logs).toHaveLength(1);
    expect(existsSync(missing)).toBe(false);
  });
});
