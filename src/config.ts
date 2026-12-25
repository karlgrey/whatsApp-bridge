import { readFileSync } from 'node:fs';
import path from 'node:path';

/** Datenverzeichnis (gitignored): Auth-State, DB, Logs, Status. */
export const DATA_DIR = path.resolve(import.meta.dirname, '../data');

/** Default-Pfad der Whitelist. */
export const CHATS_CONFIG = path.resolve(import.meta.dirname, '../config/chats.json');

/** Default-Pfad des Send-Feature-Flags (#312). */
export const SEND_CONFIG = path.resolve(import.meta.dirname, '../config/send.json');

/** Default-Pfad der App-Eingang-Konfiguration (#1714, gitignored wie chats.json: enthält Telefonnummern). */
export const APP_INBOX_CONFIG = path.resolve(import.meta.dirname, '../config/app-inbox.json');

interface WhitelistEntry {
  jid: string;
  name: string;
}

export interface SendConfig {
  enabled: boolean;
}

/** Zweiter Eingang für Apps (#1714): fremd beschreibbarer Ordner, Empfänger eng begrenzt. */
export interface AppInboxConfig {
  appInboxDir: string;
  appInboxAllowedJids: Set<string>;
}

/**
 * Lädt die Chat-Whitelist (JSON-Array von {jid, name}).
 * Fehlende oder kaputte Datei → leere Map (es wird dann NICHTS persistiert).
 */
export function loadWhitelist(file: string = CHATS_CONFIG): Map<string, string> {
  const whitelist = new Map<string, string>();
  let rawText: string;
  try {
    rawText = readFileSync(file, 'utf8');
  } catch {
    console.warn(`[config] Whitelist ${file} nicht gefunden — es wird nichts gespeichert.`);
    return whitelist;
  }
  try {
    const entries = JSON.parse(rawText) as WhitelistEntry[];
    if (!Array.isArray(entries)) throw new Error('kein JSON-Array');
    for (const entry of entries) {
      if (entry && typeof entry.jid === 'string' && entry.jid.length > 0) {
        whitelist.set(entry.jid, typeof entry.name === 'string' ? entry.name : entry.jid);
      }
    }
  } catch (err) {
    console.warn(`[config] Whitelist ${file} unlesbar (${String(err)}) — es wird nichts gespeichert.`);
    return new Map();
  }
  return whitelist;
}

/**
 * Lädt das Send-Feature-Flag (#312). Fail-safe: fehlende/kaputte Datei oder
 * `enabled` ungleich dem literalen `true` → immer `{enabled: false}` (Dry-Run).
 * Das ist die harte Vorgabe „V1 sendet niemals autonom" — Default AUS.
 */
export function loadSendConfig(file: string = SEND_CONFIG): SendConfig {
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as { enabled?: unknown };
    return { enabled: parsed.enabled === true };
  } catch {
    return { enabled: false };
  }
}

/** true, wenn `a` gleich `b` ist oder darin liegt. */
function isInside(a: string, b: string): boolean {
  const rel = path.relative(b, a);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

/**
 * Lädt die Konfiguration des App-Eingangs (#1714). Fail-safe: ohne Datei oder
 * bei jedem Fehler darin bleibt der App-Eingang AUS (`null`), der eigene
 * Briefkasten läuft weiter. Eine leere `appInboxAllowedJids`-Liste ist gültig
 * und lehnt jeden Auftrag ab. Der Ordner muss absolut sein und darf sich nicht
 * mit dem Datenverzeichnis der Bridge überschneiden.
 */
export function loadAppInboxConfig(
  file: string = APP_INBOX_CONFIG,
  dataDir: string = DATA_DIR,
): AppInboxConfig | null {
  let rawText: string;
  try {
    rawText = readFileSync(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      console.warn(`[config] App-Eingang ${file} unlesbar (${String(err)}) — App-Eingang bleibt aus.`);
    }
    return null;
  }
  try {
    const parsed = JSON.parse(rawText) as { appInboxDir?: unknown; appInboxAllowedJids?: unknown } | null;
    const dir = parsed?.appInboxDir;
    const jids = parsed?.appInboxAllowedJids;
    if (typeof dir !== 'string' || !path.isAbsolute(dir)) {
      throw new Error('appInboxDir muss ein absoluter Pfad sein');
    }
    if (!Array.isArray(jids) || !jids.every((j): j is string => typeof j === 'string' && j.length > 0)) {
      throw new Error('appInboxAllowedJids muss eine Liste nicht-leerer Strings sein');
    }
    const appInboxDir = path.resolve(dir);
    if (isInside(appInboxDir, dataDir) || isInside(dataDir, appInboxDir)) {
      throw new Error('appInboxDir darf sich nicht mit dem Datenverzeichnis der Bridge überschneiden');
    }
    return { appInboxDir, appInboxAllowedJids: new Set(jids) };
  } catch (err) {
    console.warn(`[config] App-Eingang ${file} ungültig (${String(err)}) — App-Eingang bleibt aus.`);
    return null;
  }
}
