import { describe, expect, test } from 'bun:test';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import {
  parseEnvironmentValuesForRedaction,
  readEnvironmentFileValues,
} from '../src/engine/env.ts';
import { readEnvironmentFile } from '../src/engine/environment-file-reading.ts';
import { createReleaseLayout } from '../src/engine/layout.ts';
import { ReleaseOptionsSchema } from '../src/engine/options-schema.ts';
import { releaseRedactionValues } from '../src/engine/run/stage-runner.ts';
import { StageLogRedaction } from '../src/engine/stage-log-redaction.ts';
import { createReleaseFixture } from './project-fixture.ts';

const tempRoot = temporaryRoots();

describe('tolerant environment reader for release-log redaction', () => {
  test('redacts secrets from files the strict application grammar rejects without throwing', async () => {
    const fixture = await createReleaseFixture();
    const rawText = [
      '\uFEFF# leading comment',
      '  # indented comment',
      'NOT AN ASSIGNMENT LINE',
      'NODE_ENV=production',
      'APP_SLUG=sample-app',
      'PASSWORD=secret-before-hash#tail-part',
      'LEADING_HASH_SECRET=#leading-hash-9999',
      'SPACED_SECRET=spaced-val-1111 # plain-note-not-secret',
      'INLINE_HASH_NOTE_SECRET=val-hash#mid # trailing-note',
      'EMPTY_COMMENT_SECRET= # only-comment',
      'BACKTICK_SECRET=`tick-secret-2222`',
      "SINGLE_ESC_SECRET='it\\'s-secret-11'",
      'ESCAPED_DOUBLE_SECRET="line1\\nline2\\"quoted\\\\end"',
      'DOUBLE_LITERAL_BS_SECRET="a\\\\nb-secret"',
      'TRAILING_BS_SECRET="abc-secret\\\\"',
      "TRAILING_TEXT_SECRET='single-quoted-3333' trailing",
      'SAME_LINE_TAIL_SECRET="part1-1111"part2-2222',
      'UNCLOSED_SECRET="unclosed-4444#tail',
      'NEXT_SECRET="second-5555"',
      'MULTILINE_SECRET="multi-alpha',
      'multi-beta"',
      'DUPLICATE_TOKEN=dup-first-6666',
      'DUPLICATE_TOKEN=dup-second-7777',
      'COLON_SECRET: colon-val-8888',
      'BAD_COLON_SECRET : ignored-colon-val',
      'export EXPORTED_SECRET=exp-val-9999',
      'export EMPTY_EXPORT=',
      'export',
      'AFTER_EXPORT_SECRET=after-exp-1234',
      'export=sk-proj-syntheticExportSecret123456',
      '__proto__=sk-proj-syntheticProtoSecret1010',
      'constructor=ctor-val-2020',
      '',
    ].join('\r\n');
    const invalidUtf8 = new Uint8Array([
      ...new TextEncoder().encode(rawText),
      0xff,
      0xfe,
      0x0a,
    ]);
    await writeFile(fixture.environmentFile, invalidUtf8, { mode: 0o600 });

    /* Control: the strict application grammar rejects both the file and an unquoted-# line. */
    expect(() => readEnvironmentFile(fixture.environmentFile)).toThrow();
    const root = await tempRoot('redaction-strict-');
    const hashOnly = path.join(root, 'hash.env');
    await writeFile(hashOnly, 'PASSWORD=secret-before-hash#tail-part\n', { mode: 0o600 });
    expect(() => readEnvironmentFile(hashOnly)).toThrow('quote a value that contains #');

    const options = ReleaseOptionsSchema.parse({
      ...fixture.options,
      project: {
        ...fixture.options.project,
        id: 'sample-app',
        environmentNames: {
          required: [],
          ports: [],
          database: [],
        },
      },
    });
    const secrets = await releaseRedactionValues(options, createReleaseLayout(options));
    const redaction = new StageLogRedaction(secrets);

    /* Object.prototype is untouched while secret-shaped __proto__ value still reaches redaction via Object.defineProperty. */
    expect({}.constructor).toBe(Object);
    expect(secrets).toContain('sk-proj-syntheticProtoSecret1010');

    for (const secret of [
      'secret-before-hash#tail-part',
      'secret-before-hash',
      '#leading-hash-9999',
      'spaced-val-1111',
      'val-hash',
      'val-hash#mid',
      'tick-secret-2222',
      "it\\'s-secret-11",
      "it's-secret-11",
      'line1\\nline2\\"quoted\\\\end',
      'line1\nline2\\"quoted\\\\end',
      'line1\nline2"quoted\\end',
      'a\\nb-secret',
      'a\\\nb-secret',
      'a\\\\nb-secret',
      'abc-secret\\\\',
      'abc-secret\\',
      'single-quoted-3333',
      'part1-1111',
      '"part1-1111"part2-2222',
      'unclosed-4444',
      'unclosed-4444#tail',
      'second-5555',
      'multi-alpha\nmulti-beta',
      'dup-first-6666',
      'dup-second-7777',
      'colon-val-8888',
      'exp-val-9999',
      'after-exp-1234',
      'sk-proj-syntheticExportSecret123456',
    ]) {
      expect(secrets, `missing ${JSON.stringify(secret)}`).toContain(secret);
      expect(redaction.redact(`leak=${secret}!`)).toBe('leak=[redacted]!');
    }

    /* Negative controls: non-secret values, comments (even as substrings), and `KEY : val` stay unredacted. */
    expect(secrets).not.toContain('production');
    expect(secrets).not.toContain('sample-app');
    expect(secrets.every((value) => !value.includes('plain-note-not-secret'))).toBe(true);
    expect(secrets.every((value) => !value.includes('trailing-note'))).toBe(true);
    expect(secrets.every((value) => !value.includes('only-comment'))).toBe(true);
    expect(secrets).not.toContain('ignored-colon-val');
    expect(parseEnvironmentValuesForRedaction('export=export-key-val')).toEqual([
      { key: 'export', value: 'export-key-val' },
    ]);
    expect(
      parseEnvironmentValuesForRedaction('EMPTY_TOKEN=\nNEXT_TOKEN=ok-val-1'),
    ).toEqual([
      { key: 'EMPTY_TOKEN', value: '' },
      { key: 'NEXT_TOKEN', value: 'ok-val-1' },
    ]);
  });

  test('still redacts node-issued database credentials when the environment file is empty or absent (when unread)', async () => {
    const fixture = await createReleaseFixture();
    await writeFile(fixture.environmentFile, '', { mode: 0o600 });
    const dbUrl = [
      'postgres://',
      'app-user',
      ':',
      'node-db-secret-9090',
      '@127.0.0.1:5432/sample-app',
    ].join('');
    const options = ReleaseOptionsSchema.parse({
      ...fixture.options,
      nodeIssuedDatabase: { DATABASE_URL: dbUrl },
    });
    const layout = createReleaseLayout(options);
    const emptySecrets = await releaseRedactionValues(options, layout);
    expect(emptySecrets).toContain(dbUrl);
    expect(emptySecrets).toContain('node-db-secret-9090');

    const missingPath = path.join(await tempRoot('redaction-missing-'), 'absent.env');
    const unreadSecrets = await releaseRedactionValues(options, {
      ...layout,
      environmentFile: missingPath,
      environmentRead: false,
    });
    expect(unreadSecrets).toContain(dbUrl);
    expect(unreadSecrets).toContain('node-db-secret-9090');

    await expect(readEnvironmentFileValues(missingPath)).rejects.toThrow();
    await expect(
      releaseRedactionValues(options, {
        ...layout,
        environmentFile: missingPath,
        environmentRead: true,
      }),
    ).rejects.toThrow();
  });
});
