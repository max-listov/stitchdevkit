import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import type { I18nDeclaration } from './passport-rules-schema.ts';
import { lineOf } from './semantic-ast.ts';

/** One locale file a catalog compares: its locale, its name inside the locale and its keys. */
type LocaleFile = {
  locale: string;
  name: string;
  file: string;
  keys: Set<string>;
  source: string;
};

/** A locale file whose keys are not the keys of the locale it is compared with. */
interface LocaleKeyFinding {
  file: string;
  line: number;
  snippet: string;
  detail: string;
}

const LISTED_KEYS = 10;

function flatten(value: unknown, prefix: string, into: Set<string>): void {
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    const entries = Object.entries(value);
    if (entries.length === 0 && prefix) into.add(prefix);
    for (const [key, child] of entries)
      flatten(child, prefix ? `${prefix}.${key}` : key, into);
  } else into.add(prefix);
}

function readLocaleFile(locale: string, name: string, file: string): LocaleFile {
  const source = readFileSync(file, 'utf8');
  let parsed: unknown;
  try {
    parsed = JSON.parse(source);
  } catch (error) {
    throw new Error(
      `${file} is not JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const keys = new Set<string>();
  flatten(parsed, '', keys);
  keys.delete('');
  return { locale, name, file, keys, source };
}

/**
 * The files of a catalog: `<root>/<locale>/<name>.json` (a directory per locale) or
 * `<root>/<locale>.json` (one file per locale). A catalog of fewer than two locales compares
 * nothing, and a declaration that names one is refused rather than left silent.
 */
function readCatalog(root: string, catalogRoot: string): LocaleFile[] {
  const directory = path.resolve(root, catalogRoot);
  let entries: string[];
  try {
    entries = readdirSync(directory).sort();
  } catch (error) {
    throw new Error(
      `rules.i18n names ${catalogRoot}, which cannot be read: ${String(error)}`,
    );
  }
  const files: LocaleFile[] = [];
  const locales = new Set<string>();
  for (const entry of entries) {
    const full = path.join(directory, entry);
    if (statSync(full).isDirectory()) {
      locales.add(entry);
      for (const name of readdirSync(full).sort())
        if (name.endsWith('.json'))
          files.push(readLocaleFile(entry, name, path.join(full, name)));
    } else if (entry.endsWith('.json')) {
      const locale = entry.slice(0, -'.json'.length);
      locales.add(locale);
      files.push(readLocaleFile(locale, '', full));
    }
  }
  if (locales.size < 2)
    throw new Error(
      `rules.i18n names ${catalogRoot}, which holds ${locales.size} locale(s): a catalog compares two or more`,
    );
  return files;
}

function listed(keys: readonly string[]): string {
  const shown = keys.slice(0, LISTED_KEYS).join(', ');
  return keys.length > LISTED_KEYS
    ? `${shown} and ${keys.length - LISTED_KEYS} more`
    : shown;
}

function keyLine(file: LocaleFile, key: string): number {
  const last = key.split('.').at(-1) ?? key;
  const at = file.source.indexOf(JSON.stringify(last));
  return at < 0 ? 1 : lineOf(file.source, at);
}

/**
 * Locale files whose keys differ from the reference locale's (or, without a reference, from
 * every key any locale of the catalog holds): a key one language lacks shows the reader the
 * raw key, and a key only one language holds is a translation nobody reads.
 */
export function findLocaleKeyFindings(
  root: string,
  declaration: I18nDeclaration,
): LocaleKeyFinding[] {
  const findings: LocaleKeyFinding[] = [];
  for (const catalog of declaration.catalogs) {
    const files = readCatalog(root, catalog.root);
    const locales = [...new Set(files.map((file) => file.locale))];
    if (catalog.reference !== undefined && !locales.includes(catalog.reference))
      throw new Error(
        `rules.i18n names reference locale ${catalog.reference} for ${catalog.root}, which holds ${locales.join(', ')}`,
      );
    const names = [...new Set(files.map((file) => file.name))];
    for (const name of names) {
      const sameName = files.filter((file) => file.name === name);
      const reference = sameName.find((file) => file.locale === catalog.reference);
      const expected = reference
        ? reference.keys
        : new Set(sameName.flatMap((file) => [...file.keys]));
      const against = reference ? `the ${catalog.reference} locale` : 'the other locales';
      const holds = reference ? 'holds' : 'hold';
      const doesNot = reference ? 'does not' : 'do not';
      for (const locale of locales) {
        const file = sameName.find((each) => each.locale === locale);
        if (file === undefined) {
          findings.push({
            file: path.resolve(root, catalog.root, locale),
            line: 1,
            snippet: `${locale}/${name}`,
            detail: `${catalog.root}: locale ${locale} has no ${name}, which ${against} ${holds}.`,
          });
          continue;
        }
        if (file === reference) continue;
        const missing = [...expected].filter((key) => !file.keys.has(key)).sort();
        const extra = reference
          ? [...file.keys].filter((key) => !expected.has(key)).sort()
          : [];
        if (missing.length > 0)
          findings.push({
            file: file.file,
            line: 1,
            snippet: `${missing.length} key(s) missing`,
            detail: `${locale} lacks ${missing.length} key(s) ${against} ${holds}: ${listed(missing)}.`,
          });
        if (extra.length > 0)
          findings.push({
            file: file.file,
            line: keyLine(file, extra[0] ?? ''),
            snippet: `${extra.length} key(s) only here`,
            detail: `${locale} holds ${extra.length} key(s) ${against} ${doesNot}: ${listed(extra)}.`,
          });
      }
    }
  }
  return findings;
}
