import { describe, expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { findLocaleKeyFindings } from '../src/locale-key-parity.ts';
import { I18nDeclarationSchema } from '../src/passport-rules-schema.ts';

const tempRoot = temporaryRoots();

async function catalog(files: Record<string, unknown>): Promise<string> {
  const root = await tempRoot('devkit-locale-keys-');
  for (const [name, value] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, 'messages', name)), { recursive: true });
    await writeFile(path.join(root, 'messages', name), JSON.stringify(value, null, 2));
  }
  return root;
}

function judged(root: string, reference?: string): string[] {
  const declaration = I18nDeclarationSchema.parse({
    catalogs: [{ root: 'messages', ...(reference ? { reference } : {}) }],
  });
  return findLocaleKeyFindings(root, declaration).map(
    (finding) => `${path.relative(root, finding.file)}:${finding.line} ${finding.detail}`,
  );
}

describe('locale-key-parity', () => {
  test('a directory per locale: missing and extra keys, and a missing file, against the reference', async () => {
    const root = await catalog({
      'ru/public.json': { nav: { home: 'Acasă', about: 'Despre' }, title: 'Site' },
      'ru/admin.json': { save: 'Salvează' },
      'ro/public.json': { nav: { home: 'Acasă' }, title: 'Site', stale: 'Vechi' },
      'ro/admin.json': { save: 'Salvează' },
      'en/public.json': { nav: { home: 'Home', about: 'About' }, title: 'Site' },
    });
    expect(judged(root, 'ru')).toEqual([
      'messages/ro/public.json:1 ro lacks 1 key(s) the ru locale holds: nav.about.',
      'messages/ro/public.json:6 ro holds 1 key(s) the ru locale does not: stale.',
      'messages/en:1 messages: locale en has no admin.json, which the ru locale holds.',
    ]);
  });

  test('a file per locale without a reference is compared with every key of the catalog', async () => {
    const root = await catalog({
      'ru.json': { a: '1', b: '2' },
      'ro.json': { a: '1', c: '3' },
    });
    expect(judged(root)).toEqual([
      'messages/ro.json:1 ro lacks 1 key(s) the other locales hold: b.',
      'messages/ru.json:1 ru lacks 1 key(s) the other locales hold: c.',
    ]);
  });

  test('catalogs that agree give nothing, and one that compares nothing is refused', async () => {
    const same = await catalog({
      'ru.json': { a: { b: '1' } },
      'ro.json': { a: { b: '2' } },
    });
    expect(judged(same, 'ru')).toEqual([]);
    const single = await catalog({ 'ru.json': { a: '1' } });
    expect(() => judged(single)).toThrow(
      'holds 1 locale(s): a catalog compares two or more',
    );
    expect(() => judged(same, 'en')).toThrow('reference locale en');
  });
});
