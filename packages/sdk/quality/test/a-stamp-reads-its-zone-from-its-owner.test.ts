import { describe, expect, test } from 'bun:test';
import { mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import {
  OwnerFileError as PublicOwnerFileError,
  readOwnerFile as publicReadOwnerFile,
} from '../src/backlog-entry.ts';
import { appendParticipant } from '../src/document-participants.ts';
import { documentPassportAt } from '../src/document-passport.ts';
import { documentStamp, stampDocument } from '../src/document-stamp.ts';
import {
  OwnerFileError,
  readOwnerFile,
  resolveDocumentStampZone,
} from '../src/document-stamp-zone.ts';
import { parsePassport, parsePassportForCatalog } from '../src/passport.ts';
import { ownerEnvironment } from './fixtures/owner-zone.ts';

const roots = temporaryRoots();
const cli = path.resolve(import.meta.dir, '../src/semantic-cli.ts');
const winter = new Date('2026-01-15T04:00:00Z');
const summer = new Date('2026-07-15T04:00:00Z');

const DOCUMENT = `---
title: Example
description: A document whose stamp is the subject.
status: inbox
created: 2026-01-01 10:00 +00:00
updated: 2026-01-01 10:00 +00:00
---

Body.
`;

/** A repository with one document, and the passport rules it declares. */
async function repository(rules?: Record<string, unknown>, name = 'example/project') {
  const root = await roots('stamp-zone-');
  await writeFile(
    path.join(root, '.passport.json'),
    JSON.stringify({
      schemaVersion: 1,
      identity: { repositoryId: name, policy: 'own-private' },
      ...(rules === undefined ? {} : { rules }),
    }),
  );
  const file = path.join(root, 'docs', 'note.md');
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, DOCUMENT);
  return { root, file };
}

/** An owned configuration directory that holds no owner file. */
async function noOwner() {
  return { XDG_CONFIG_HOME: await roots('no-owner-') };
}

const updatedOf = (text: string) => /\nupdated: (.+)\n/.exec(text)?.[1];

describe('the owner file', () => {
  test('names the zone of a repository that declares none, and a move is that file alone', async () => {
    const { root, file } = await repository();
    const passport = await readFile(path.join(root, '.passport.json'), 'utf8');
    const perth = await ownerEnvironment('Australia/Perth');
    const first = await stampDocument({ file, now: winter, environment: perth });
    expect(first.stamp).toBe('2026-01-15 12:00 +08:00');
    expect(first.zone).toEqual({
      zone: 'Australia/Perth',
      source: {
        kind: 'owner-file',
        file: path.join(perth.XDG_CONFIG_HOME ?? '', 'devkit', 'owner.json'),
      },
    });
    const novosibirsk = await ownerEnvironment('Asia/Novosibirsk');
    const second = await stampDocument({ file, now: winter, environment: novosibirsk });
    expect(second.stamp).toBe('2026-01-15 11:00 +07:00');
    expect(updatedOf(await readFile(file, 'utf8'))).toBe('2026-01-15 11:00 +07:00');
    expect(await readFile(path.join(root, '.passport.json'), 'utf8')).toBe(passport);
  });

  test('gives a zone with summer time the offset of the stamped moment', async () => {
    const { file } = await repository();
    const berlin = await ownerEnvironment('Europe/Berlin');
    expect((await stampDocument({ file, now: winter, environment: berlin })).stamp).toBe(
      '2026-01-15 05:00 +01:00',
    );
    expect((await stampDocument({ file, now: summer, environment: berlin })).stamp).toBe(
      '2026-07-15 06:00 +02:00',
    );
    expect(documentStamp(new Date('2026-03-29T00:59:00Z'), 'Europe/Berlin')).toBe(
      '2026-03-29 01:59 +01:00',
    );
    expect(documentStamp(new Date('2026-03-29T01:00:00Z'), 'Europe/Berlin')).toBe(
      '2026-03-29 03:00 +02:00',
    );
  });

  test('an unreadable zone, shape or file is refused by its path and the document is untouched', async () => {
    const { file } = await repository();
    const cases: [string | null, string][] = [
      [
        JSON.stringify({ schema: 'devkit-owner/v1', timeZone: 'Nowhere/Land' }),
        'timeZone Nowhere/Land',
      ],
      ['{"schema":', ': not readable JSON'],
      [JSON.stringify({ timeZone: 'Asia/Novosibirsk' }), 'schema'],
      [null, ': cannot be read'],
    ];
    for (const [text, reason] of cases) {
      const config = await roots('owner-broken-');
      const owner = path.join(config, 'devkit', 'owner.json');
      await mkdir(text === null ? owner : path.dirname(owner), { recursive: true });
      if (text !== null) await writeFile(owner, text);
      const environment = { XDG_CONFIG_HOME: config };
      for (const write of [
        () => stampDocument({ file, environment }),
        () =>
          appendParticipant({
            file,
            environment,
            fields: {
              role: 'edited',
              harness: 'Codex Desktop',
              model: 'test-model',
              address: 'host-a:session-a',
            },
          }),
      ]) {
        const refusal = await write().then(
          () => '',
          (error: unknown) => String(error),
        );
        expect(refusal).toContain(`document-stamp-owner-file-invalid: ${owner}`);
        expect(refusal).toContain(reason);
        expect(await readFile(file, 'utf8')).toBe(DOCUMENT);
      }
    }
  });

  test('a field a newer suite adds to the owner file does not refuse it', async () => {
    const { file } = await repository();
    const config = await roots('owner-newer-');
    await mkdir(path.join(config, 'devkit'));
    await writeFile(
      path.join(config, 'devkit', 'owner.json'),
      JSON.stringify({
        schema: 'devkit-owner/v1',
        timeZone: 'Asia/Novosibirsk',
        name: 'later',
      }),
    );
    const stamped = await stampDocument({
      file,
      now: winter,
      environment: { XDG_CONFIG_HOME: config },
    });
    expect(stamped.stamp).toBe('2026-01-15 11:00 +07:00');
  });
});

describe('the passport', () => {
  test('is read before the owner file', async () => {
    const { root, file } = await repository({ documentTimeZone: 'Asia/Novosibirsk' });
    const stamped = await stampDocument({
      file,
      now: winter,
      environment: await ownerEnvironment('Australia/Perth'),
    });
    expect(stamped.stamp).toBe('2026-01-15 11:00 +07:00');
    expect(stamped.zone.source).toEqual({
      kind: 'passport',
      file: path.join(root, '.passport.json'),
      field: 'rules.documentTimeZone',
    });
  });

  test('of the document, not of the directory the command runs in', async () => {
    const caller = await repository(
      { documentTimeZone: 'Asia/Novosibirsk' },
      'example/caller',
    );
    const sibling = await repository(
      { documentTimeZone: 'Australia/Perth' },
      'example/sibling',
    );
    const link = path.join(caller.root, 'docs', 'linked.md');
    await symlink(sibling.file, link);
    for (const target of [sibling.file, link]) {
      const result = await runProcess(['bun', cli, 'stamp', target], caller.root, {
        environmentWith: await noOwner(),
      });
      expect(result.exitCode, result.stderr).toBe(0);
      expect(result.stdout).toContain(
        `+08:00 · Australia/Perth from ${path.join(sibling.root, '.passport.json')} rules.documentTimeZone`,
      );
    }
    expect(updatedOf(await readFile(caller.file, 'utf8'))).toBe(
      '2026-01-01 10:00 +00:00',
    );
  });

  test('an unreadable zone refuses the passport by its root and field, never falling through to the owner file', async () => {
    const { root, file } = await repository({ documentTimeZone: 'Nowhere/Land' });
    for (const args of [
      ['stamp', file],
      [
        'stamp',
        '--participant',
        'role=edited,harness=Codex Desktop,model=test-model,address=host-a:session-a',
        file,
      ],
    ]) {
      const result = await runProcess(['bun', cli, ...args], root, {
        environmentWith: await ownerEnvironment('Australia/Perth'),
      });
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain(
        `document-stamp-zone-unreadable: ${path.join(root, '.passport.json')}`,
      );
      expect(result.stderr).toContain('rules.documentTimeZone: Nowhere/Land');
      expect(result.stdout).toBe('');
      expect(await readFile(file, 'utf8')).toBe(DOCUMENT);
    }
  });
});

describe('the two readers of a passport', () => {
  const text = (documentTimeZone: unknown) =>
    JSON.stringify({
      schemaVersion: 1,
      identity: { repositoryId: 'owner/repo' },
      rules: { documentTimeZone },
    });

  test('the repository refuses a zone it cannot read; the catalog keeps the repository', () => {
    expect(() => parsePassport({ text: text('Nowhere/Land'), root: '/repo' })).toThrow(
      '.passport.json in /repo is not a repository declaration: rules.documentTimeZone: Nowhere/Land is not a zone this runtime can read',
    );
    const kept = parsePassportForCatalog({
      text: text('Nowhere/Land'),
      root: '/catalog',
    });
    expect(kept.identity.repositoryId).toBe('owner/repo');
    expect(parsePassport({ text: text('Europe/Berlin'), root: '/repo' }).rules).toEqual({
      documentTimeZone: 'Europe/Berlin',
    });
  });

  test('both refuse a zone that is not a name', () => {
    for (const parse of [parsePassport, parsePassportForCatalog])
      for (const value of [7, ''])
        expect(() => parse({ text: text(value), root: '/repo' })).toThrow(
          'rules.documentTimeZone',
        );
  });
});

describe('neither declared', () => {
  test('the stamp is in the zone of the system it runs on, and says so in both modes', async () => {
    const { root, file } = await repository();
    for (const args of [
      ['stamp', file],
      [
        'stamp',
        '--participant',
        'role=edited,harness=Codex Desktop,model=test-model,address=host-a:session-a',
        file,
      ],
    ]) {
      const result = await runProcess(['bun', cli, ...args], root, {
        environmentWith: { ...(await noOwner()), TZ: 'Europe/Berlin' },
      });
      expect(result.exitCode, result.stderr).toBe(0);
      expect(result.stdout).toMatch(
        / [+-]\d\d:\d\d · Europe\/Berlin from the system \(no rules\.documentTimeZone; no owner file at \/.+\/devkit\/owner\.json\)$/,
      );
    }
    expect(await readFile(file, 'utf8')).toContain('role: edited');
  });

  test('a system zone this runtime cannot read is refused, naming the field and the owner file', async () => {
    const { root, file } = await repository();
    const environment = await noOwner();
    const refusal = await resolveDocumentStampZone({
      file,
      governing: await documentPassportAt(file),
      environment,
      systemTimeZone: 'Nowhere/Land',
    }).then(
      () => '',
      (error: unknown) => String(error),
    );
    expect(refusal).toContain('document-stamp-zone-undeclared');
    expect(refusal).toContain(
      `rules.documentTimeZone in ${path.join(root, '.passport.json')}`,
    );
    expect(refusal).toContain(
      path.join(environment.XDG_CONFIG_HOME, 'devkit', 'owner.json'),
    );
    const empty = await resolveDocumentStampZone({
      file,
      governing: null,
      environment: {},
      systemTimeZone: '',
    }).then(
      () => '',
      (error: unknown) => String(error),
    );
    expect(empty).toContain('the system names no zone');
    expect(empty).toContain(
      '$XDG_CONFIG_HOME/devkit/owner.json or $HOME/.config/devkit/owner.json',
    );
  });

  test('a relative XDG_CONFIG_HOME is passed over for HOME', async () => {
    const home = await roots('owner-home-');
    await mkdir(path.join(home, '.config', 'devkit'), { recursive: true });
    await writeFile(
      path.join(home, '.config', 'devkit', 'owner.json'),
      JSON.stringify({ schema: 'devkit-owner/v1', timeZone: 'Australia/Perth' }),
    );
    const { file } = await repository();
    const stamped = await stampDocument({
      file,
      now: winter,
      environment: { XDG_CONFIG_HOME: 'relative/config', HOME: home },
    });
    expect(stamped.zone.source).toEqual({
      kind: 'owner-file',
      file: path.join(home, '.config', 'devkit', 'owner.json'),
    });
  });
});

describe('strict readOwnerFile', () => {
  test('reads through XDG_CONFIG_HOME (winning over HOME) and through HOME, preserving future keys', async () => {
    expect(publicReadOwnerFile).toBe(readOwnerFile);
    expect(PublicOwnerFileError).toBe(OwnerFileError);

    const xdg = await roots('strict-owner-xdg-');
    const home = await roots('strict-owner-home-');
    const xdgFile = path.join(xdg, 'devkit', 'owner.json');
    const homeFile = path.join(home, '.config', 'devkit', 'owner.json');
    await mkdir(path.dirname(xdgFile), { recursive: true });
    await mkdir(path.dirname(homeFile), { recursive: true });
    await writeFile(
      xdgFile,
      JSON.stringify({
        schema: 'devkit-owner/v1',
        timeZone: 'Asia/Yerevan',
        futureField: 'kept',
      }),
    );
    await writeFile(
      homeFile,
      JSON.stringify({ schema: 'devkit-owner/v1', timeZone: 'Europe/Berlin' }),
    );

    const fromXdg = await readOwnerFile({ XDG_CONFIG_HOME: xdg, HOME: home });
    expect(fromXdg).toEqual({
      file: xdgFile,
      timeZone: 'Asia/Yerevan',
      owner: {
        schema: 'devkit-owner/v1',
        timeZone: 'Asia/Yerevan',
        futureField: 'kept',
      },
    });

    const fromHome = await readOwnerFile({ HOME: home });
    expect(fromHome).toEqual({
      file: homeFile,
      timeZone: 'Europe/Berlin',
      owner: { schema: 'devkit-owner/v1', timeZone: 'Europe/Berlin' },
    });

    const fromHomeIgnoringRelativeXdg = await readOwnerFile({
      XDG_CONFIG_HOME: 'relative/path',
      HOME: home,
    });
    expect(fromHomeIgnoringRelativeXdg.file).toBe(homeFile);
    expect(fromHomeIgnoringRelativeXdg.timeZone).toBe('Europe/Berlin');
  });

  test('refuses missing environment, missing file, bad JSON, schema mismatch, unknown IANA zone and unreadable path without falling back to TZ', async () => {
    const missingEnvError = await readOwnerFile({ TZ: 'Europe/Berlin' }).then(
      () => null,
      (error: unknown) => error,
    );
    expect(missingEnvError).toBeInstanceOf(OwnerFileError);
    if (missingEnvError instanceof OwnerFileError) {
      expect(missingEnvError.code).toBe('owner-file-missing');
      expect(missingEnvError.file).toBeNull();
      expect(missingEnvError.message).toContain('$XDG_CONFIG_HOME/devkit/owner.json');
    }

    const emptyXdg = await roots('strict-owner-absent-');
    const absentFile = path.join(emptyXdg, 'devkit', 'owner.json');
    const missingFileError = await readOwnerFile({
      XDG_CONFIG_HOME: emptyXdg,
      TZ: 'Europe/Berlin',
    }).then(
      () => null,
      (error: unknown) => error,
    );
    expect(missingFileError).toBeInstanceOf(OwnerFileError);
    if (missingFileError instanceof OwnerFileError) {
      expect(missingFileError.code).toBe('owner-file-missing');
      expect(missingFileError.file).toBe(absentFile);
      expect(missingFileError.message).toContain(absentFile);
      expect(missingFileError.message).not.toContain('Europe/Berlin');
    }

    const invalidCases: Array<[string, string | null, OwnerFileError['code'], string]> = [
      ['invalid JSON', '{"schema":', 'owner-file-invalid', 'not readable JSON'],
      [
        'schema mismatch',
        JSON.stringify({ schema: 'wrong/v0', timeZone: 'Asia/Yerevan' }),
        'owner-file-invalid',
        'schema',
      ],
      [
        'unknown IANA zone',
        JSON.stringify({ schema: 'devkit-owner/v1', timeZone: 'Nowhere/Land' }),
        'owner-file-invalid',
        'Nowhere/Land',
      ],
      ['unreadable directory', null, 'owner-file-unreadable', 'cannot be read'],
    ];

    for (const [, content, expectedCode, expectedReason] of invalidCases) {
      const configDir = await roots('strict-owner-invalid-');
      const file = path.join(configDir, 'devkit', 'owner.json');
      await mkdir(content === null ? file : path.dirname(file), { recursive: true });
      if (content !== null) await writeFile(file, content);

      const caught = await readOwnerFile({
        XDG_CONFIG_HOME: configDir,
        TZ: 'Europe/Berlin',
      }).then(
        () => null,
        (error: unknown) => error,
      );
      expect(caught).toBeInstanceOf(OwnerFileError);
      if (caught instanceof OwnerFileError) {
        expect(caught.code).toBe(expectedCode);
        expect(caught.file).toBe(file);
        expect(caught.message).toContain(file);
        expect(caught.message).toContain(expectedReason);
      }
    }
  });
});
