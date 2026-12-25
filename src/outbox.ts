import type { SendConfig } from './config.js';

/**
 * Reiner Entscheidungs-/Mapping-Layer für den Outbox-Send-Kanal (#312).
 * Bewusst ohne fs/Netz, damit die Regeln ohne Mocks testbar sind — analog
 * zu pipeline.ts auf der Empfangsseite.
 */

export interface OutboxEntry {
  chatJid: string;
  text: string;
}

/** Minimal-Info für Log/Ablage, auch wenn die Payload kaputt/unvollständig ist. */
export interface OutboxLogEntry {
  chatJid: string;
  text: string;
}

export type OutboxDecision =
  | { action: 'send'; entry: OutboxEntry }
  | { action: 'dry-run'; entry: OutboxEntry }
  | { action: 'reject'; reason: string; entry: OutboxLogEntry };

/**
 * Entscheidet, was mit einer Outbox-Datei passiert. Reihenfolge bewusst:
 * erst Format, dann Whitelist, erst danach das Feature-Flag — eine
 * Nicht-Whitelist-Nachricht wird NIE gesendet, egal wie das Flag steht.
 *
 * - `reject`: ungültiges Format ODER Chat nicht auf der Whitelist.
 * - `dry-run`: gültig + whitelisted, aber Feature-Flag aus (Default) — es
 *   wird NICHTS gesendet, nur geloggt, was gesendet WÜRDE.
 * - `send`: gültig + whitelisted + Feature-Flag explizit an.
 */
export function decideOutboxAction(
  raw: unknown,
  whitelist: Map<string, string>,
  sendConfig: SendConfig,
): OutboxDecision {
  const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : null;
  const chatJid = obj && typeof obj.chatJid === 'string' ? obj.chatJid : '';
  const text = obj && typeof obj.text === 'string' ? obj.text : '';

  if (!chatJid || !text) {
    return {
      action: 'reject',
      reason: 'ungültiges Format: chatJid/text fehlen oder sind kein nicht-leerer String',
      entry: { chatJid: chatJid || 'unbekannt', text },
    };
  }

  if (!whitelist.has(chatJid)) {
    return {
      action: 'reject',
      reason: `Chat nicht auf der Whitelist: ${chatJid}`,
      entry: { chatJid, text },
    };
  }

  const entry: OutboxEntry = { chatJid, text };
  return sendConfig.enabled ? { action: 'send', entry } : { action: 'dry-run', entry };
}

/** Längengrenze für App-Aufträge, gleiche Werte wie `tools/wa-send.sh` (TheBrain2, `tools/kontext.py`). */
export const APP_MAX_SENTENCES = 2;
export const APP_MAX_CHARS = 250;

const MONTH =
  '(?:januar|februar|märz|april|mai|juni|juli|august|september|oktober|november|dezember|' +
  'jan|feb|mär|apr|jun|jul|aug|sept?|okt|nov|dez)(?![\\p{L}\\p{N}_])';
/** Punkte, die keinen Satz beenden: Datum „13.01.", „13. Januar", Abkürzungen. */
const NOT_SENTENCE_END = new RegExp(
  '(?<![\\p{L}\\p{N}_])(?:\\d{1,2}\\.\\d{1,2}\\.|\\d{1,2}\\.(?=\\s*' + MONTH + ')|' +
    '(?:z|u|d|ca|nr|str|bzw|ggf|inkl|evtl|vgl|tel|dr|mo|di|mi|do|fr|sa|[a-z])\\.)',
  'giu',
);
const SIGNATURE = /^(?:(?:lg|vg|gruß|grüße|liebe grüße|viele grüße)[\s,]*)?(?:micha)?[\s,!.]*$/iu;

/** Zahl der Sätze, portiert aus `saetze()` in `tools/kontext.py`: Grußformel/Unterschrift am Ende zählt nicht. */
export function countSentences(text: string): number {
  const parts = text
    .replace(NOT_SENTENCE_END, (m) => m.replaceAll('.', ' '))
    .split(/(?<=[.!?…])\s+/u)
    .map((p) => p.trim())
    .filter((p) => /[\p{L}\p{N}_]/u.test(p));
  if (parts.length > 1 && SIGNATURE.test(parts[parts.length - 1]!)) parts.pop();
  return parts.length;
}

/**
 * JID nur in enger Form übernehmen, sonst 'unbekannt': der Wert kommt aus einer
 * fremd beschreibbaren Datei und landet in Logzeilen (keine Zeilenumbrüche, kein `|`).
 */
function safeJid(value: unknown): string {
  return typeof value === 'string' && /^[A-Za-z0-9._:-]{1,64}@[a-z.]{1,20}$/.test(value) ? value : 'unbekannt';
}

/**
 * Entscheidung für einen Auftrag aus dem App-Eingang (#1714): enger als
 * `decideOutboxAction` (erlaubte Empfänger, Textlänge), dessen Regeln
 * (Whitelist, Feature-Flag) danach zusätzlich gelten.
 */
export function decideAppInboxAction(
  raw: unknown,
  allowedJids: ReadonlySet<string>,
  whitelist: Map<string, string>,
  sendConfig: SendConfig,
): OutboxDecision {
  const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const chatJid = safeJid(obj.chatJid);
  const text = typeof obj.text === 'string' ? obj.text : '';
  const reject = (reason: string): OutboxDecision => ({ action: 'reject', reason, entry: { chatJid, text } });

  if (chatJid === 'unbekannt' || !text.trim()) {
    return reject('ungültiges Format: chatJid/text fehlen, sind leer oder ungültig');
  }
  if (!allowedJids.has(chatJid)) {
    return reject(`Empfänger für den App-Eingang nicht erlaubt: ${chatJid}`);
  }
  const chars = [...text].length;
  if (chars > APP_MAX_CHARS) {
    return reject(`Text zu lang: ${chars} Zeichen (höchstens ${APP_MAX_CHARS})`);
  }
  const sentences = countSentences(text);
  if (sentences > APP_MAX_SENTENCES) {
    return reject(`Text zu lang: ${sentences} Sätze (höchstens ${APP_MAX_SENTENCES})`);
  }
  return decideOutboxAction({ chatJid, text }, whitelist, sendConfig);
}

export type SentLogResult = 'sent' | 'dry-run' | 'failed' | 'rejected';

/** Formatiert eine Zeile für data/sent.log: `<ISO-Timestamp> | <chatJid> | <Ergebnis>[ | Detail]`. */
export function formatSentLogLine(
  entry: OutboxLogEntry,
  result: SentLogResult,
  detail?: string,
): string {
  const base = `${new Date().toISOString()} | ${entry.chatJid} | ${result}`;
  return `${detail ? `${base} | ${detail}` : base}\n`;
}
