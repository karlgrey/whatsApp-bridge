import { describe, it, expect, vi } from 'vitest';
import { loadWhitelist, loadSendConfig, loadAppInboxConfig } from './config.js';
import { writeFileSync, rmSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

describe('loadWhitelist', () => {
  it('liefert leere Map wenn Datei fehlt', () => {
    expect(loadWhitelist('/tmp/wab-nope.json').size).toBe(0);
  });
  it('lädt {jid,name}-Einträge', () => {
    writeFileSync('/tmp/wab-chats.json', JSON.stringify([{ jid: '4917xxx@s.whatsapp.net', name: 'Wanja' }]));
    const wl = loadWhitelist('/tmp/wab-chats.json');
    expect(wl.get('4917xxx@s.whatsapp.net')).toBe('Wanja');
    rmSync('/tmp/wab-chats.json');
  });
});

describe('loadSendConfig', () => {
  it('liefert enabled:false wenn Datei fehlt (fail-safe Default)', () => {
    expect(loadSendConfig('/tmp/wab-send-nope.json')).toEqual({ enabled: false });
  });

  it('liefert enabled:false bei kaputtem JSON', () => {
    writeFileSync('/tmp/wab-send-broken.json', '{ nicht: json');
    expect(loadSendConfig('/tmp/wab-send-broken.json')).toEqual({ enabled: false });
    rmSync('/tmp/wab-send-broken.json');
  });

  it('liefert enabled:false wenn das Feld fehlt oder nicht genau true ist', () => {
    writeFileSync('/tmp/wab-send-empty.json', JSON.stringify({}));
    expect(loadSendConfig('/tmp/wab-send-empty.json')).toEqual({ enabled: false });
    writeFileSync('/tmp/wab-send-truthy.json', JSON.stringify({ enabled: 'yes' }));
    expect(loadSendConfig('/tmp/wab-send-truthy.json')).toEqual({ enabled: false });
    rmSync('/tmp/wab-send-empty.json');
    rmSync('/tmp/wab-send-truthy.json');
  });

  it('liefert enabled:true wenn explizit gesetzt', () => {
    writeFileSync('/tmp/wab-send-on.json', JSON.stringify({ enabled: true }));
    expect(loadSendConfig('/tmp/wab-send-on.json')).toEqual({ enabled: true });
    rmSync('/tmp/wab-send-on.json');
  });
});

describe('loadAppInboxConfig (#1714)', () => {
  const load = (content: unknown, dataDir = '/srv/bridge/data') => {
    const file = path.join(mkdtempSync(path.join(tmpdir(), 'wab-appcfg-')), 'app-inbox.json');
    writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      return { config: loadAppInboxConfig(file, dataDir), warned: warn.mock.calls.length > 0 };
    } finally {
      warn.mockRestore();
    }
  };
  const jids = ['4917xxx@s.whatsapp.net'];

  it('ohne Datei: App-Eingang aus', () => {
    expect(loadAppInboxConfig('/tmp/wab-app-inbox-nope.json')).toBeNull();
  });

  it('lädt Ordner und erlaubte Empfänger', () => {
    expect(load({ appInboxDir: '/opt/app/data/wa-outbox/', appInboxAllowedJids: jids }).config).toEqual({
      appInboxDir: '/opt/app/data/wa-outbox',
      appInboxAllowedJids: new Set(jids),
    });
  });

  it.each([
    ['kaputtes JSON', '{ nicht: json'],
    ['null', 'null'],
    ['Ordner fehlt', { appInboxAllowedJids: jids }],
    ['relativer Ordner', { appInboxDir: 'data/x', appInboxAllowedJids: jids }],
    ['Empfängerliste fehlt', { appInboxDir: '/opt/x' }],
    ['Empfänger kein String', { appInboxDir: '/opt/x', appInboxAllowedJids: [1] }],
    ['Ordner im Datenverzeichnis', { appInboxDir: '/srv/bridge/data/outbox', appInboxAllowedJids: jids }],
    ['Ordner über dem Datenverzeichnis', { appInboxDir: '/srv/bridge', appInboxAllowedJids: jids }],
  ])('ungültig (%s): Warnung, App-Eingang aus', (_name, content) => {
    expect(load(content)).toEqual({ config: null, warned: true });
  });
});
