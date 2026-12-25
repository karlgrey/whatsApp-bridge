import { describe, it, expect } from 'vitest';
import { decideOutboxAction, decideAppInboxAction, countSentences, formatSentLogLine } from './outbox.js';

const whitelist = new Map([['4917xxx@s.whatsapp.net', 'Wanja']]);

describe('decideOutboxAction', () => {
  it('sendet, wenn whitelisted + Feature-Flag an', () => {
    const decision = decideOutboxAction(
      { chatJid: '4917xxx@s.whatsapp.net', text: 'Pumpe ist da.' },
      whitelist,
      { enabled: true },
    );
    expect(decision).toEqual({
      action: 'send',
      entry: { chatJid: '4917xxx@s.whatsapp.net', text: 'Pumpe ist da.' },
    });
  });

  it('Dry-Run, wenn whitelisted aber Feature-Flag aus (Default)', () => {
    const decision = decideOutboxAction(
      { chatJid: '4917xxx@s.whatsapp.net', text: 'Pumpe ist da.' },
      whitelist,
      { enabled: false },
    );
    expect(decision).toEqual({
      action: 'dry-run',
      entry: { chatJid: '4917xxx@s.whatsapp.net', text: 'Pumpe ist da.' },
    });
  });

  it('verweigert Chats außerhalb der Whitelist, auch bei enabled:true', () => {
    const decision = decideOutboxAction(
      { chatJid: '4930999@s.whatsapp.net', text: 'Hallo' },
      whitelist,
      { enabled: true },
    );
    expect(decision.action).toBe('reject');
    if (decision.action === 'reject') {
      expect(decision.reason).toMatch(/Whitelist/);
      expect(decision.entry.chatJid).toBe('4930999@s.whatsapp.net');
    }
  });

  it('verweigert fehlendes/leeres chatJid', () => {
    const decision = decideOutboxAction({ text: 'Hallo' }, whitelist, { enabled: true });
    expect(decision.action).toBe('reject');
  });

  it('verweigert fehlenden/leeren text', () => {
    const decision = decideOutboxAction(
      { chatJid: '4917xxx@s.whatsapp.net', text: '' },
      whitelist,
      { enabled: true },
    );
    expect(decision.action).toBe('reject');
  });

  it('verweigert komplett kaputte Payloads (kein Objekt)', () => {
    const decision = decideOutboxAction('nicht ein objekt', whitelist, { enabled: true });
    expect(decision.action).toBe('reject');
    if (decision.action === 'reject') {
      expect(decision.entry.chatJid).toBe('unbekannt');
    }
  });

  it('verweigert null-Payload', () => {
    const decision = decideOutboxAction(null, whitelist, { enabled: true });
    expect(decision.action).toBe('reject');
  });
});

describe('formatSentLogLine', () => {
  it('formatiert eine sent-Zeile mit ISO-Timestamp, chatJid, Ergebnis', () => {
    const line = formatSentLogLine({ chatJid: '4917xxx@s.whatsapp.net', text: 'Hi' }, 'sent');
    expect(line).toMatch(
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z \| 4917xxx@s\.whatsapp\.net \| sent\n$/,
    );
  });

  it('hängt Detail an, wenn vorhanden (z. B. Fehlermeldung)', () => {
    const line = formatSentLogLine(
      { chatJid: '4917xxx@s.whatsapp.net', text: 'Hi' },
      'failed',
      'Timeout',
    );
    expect(line).toMatch(/\| failed \| Timeout\n$/);
  });
});

describe('countSentences (Port von saetze() aus TheBrain2 tools/kontext.py)', () => {
  it.each([
    ['Farmhouse: neu 01.–03.12. (statt 30.11.–02.12.). Micha', 1],
    ['U19, So 13.01.: Check-out 18:00 (statt 11:00). Micha', 1],
    ['Eins. Zwei! Drei?', 3],
    ['Komm am 13. Januar. Bring z. B. Farbe mit. LG Micha', 2],
    ['Neue Tür. Alles gut.', 2],
    ['', 0],
  ])('%s → %i', (text, expected) => {
    expect(countSentences(text)).toBe(expected);
  });
});

describe('decideAppInboxAction (#1714)', () => {
  const wanja = '4917xxx@s.whatsapp.net';
  const micha = '4916xxx@s.whatsapp.net';
  const wl = new Map([[wanja, 'Wanja'], [micha, 'Micha']]);
  const decideApp = (raw: unknown, enabled = true, allowed = new Set([wanja])) =>
    decideAppInboxAction(raw, allowed, wl, { enabled });

  it('sendet an erlaubten Empfänger, Dry-Run bei ausgeschaltetem Flag', () => {
    expect(decideApp({ chatJid: wanja, text: 'Hallo' }).action).toBe('send');
    expect(decideApp({ chatJid: wanja, text: 'Hallo' }, false).action).toBe('dry-run');
  });

  it('verweigert Whitelist-Chats, die nicht für den App-Eingang erlaubt sind', () => {
    const d = decideApp({ chatJid: micha, text: 'Hallo' });
    expect(d).toMatchObject({ action: 'reject', reason: expect.stringMatching(/nicht erlaubt/) });
  });

  it('erlaubter Empfänger, der nicht auf der Whitelist steht: verweigert', () => {
    const other = '4930999@s.whatsapp.net';
    expect(decideApp({ chatJid: other, text: 'Hallo' }, true, new Set([other])).action).toBe('reject');
  });

  it('Textlänge: 250 Zeichen und zwei Sätze gehen, mehr nicht', () => {
    expect(decideApp({ chatJid: wanja, text: 'ä'.repeat(250) }).action).toBe('send');
    expect(decideApp({ chatJid: wanja, text: 'ä'.repeat(251) }).action).toBe('reject');
    expect(decideApp({ chatJid: wanja, text: 'Eins. Zwei.' }).action).toBe('send');
    expect(decideApp({ chatJid: wanja, text: 'Eins. Zwei. Drei.' }).action).toBe('reject');
  });

  it.each([null, 'x', [], {}, { chatJid: wanja }, { chatJid: wanja, text: '  ' }])('verweigert ungültiges Format %j', (raw) => {
    expect(decideApp(raw).action).toBe('reject');
  });

  it('übernimmt keine JID mit Zeilenumbruch oder Trennzeichen ins Log', () => {
    const d = decideApp({ chatJid: `x\n2026 | ${micha} | sent`, text: 'Hallo' });
    expect(d).toMatchObject({ action: 'reject', entry: { chatJid: 'unbekannt' } });
  });
});
