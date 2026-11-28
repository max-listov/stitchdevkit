import { expect, test } from 'bun:test';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import {
  CONSUMER_ORIGIN_ISSUER_FILE,
  readOriginIssuerNode,
} from '../src/consumer-update/origin-host.ts';
import { consumerOriginProfilePath } from '../src/consumer-update/origin-profile.ts';
import {
  handOffApplyToOwningCommand,
  ownerHandoffArguments,
} from '../src/consumer-update/owner-handoff.ts';

const root = temporaryRoots();

/*
 * The standalone updater cannot ask a Wire node for authority, so an apply is the owning command's. The
 * updater passes it on, with the issuer the machine's origin profile names, and relays the answer; where
 * no owning command is installed it says so and the person is told the command to run.
 */
const REQUEST = {
  consumerRoot: '/work/project',
  issuerNode: null,
  align: false,
  tag: null,
  installFile: null,
  json: false,
};

test('the owning command is asked for what the updater was asked for, and for one JSON answer', () => {
  expect(ownerHandoffArguments(REQUEST)).toEqual(['consumer-update', '/work/project']);
  expect(
    ownerHandoffArguments({
      ...REQUEST,
      issuerNode: 'dev',
      align: true,
      tag: 'v0.236.0',
      installFile: '/work/install.json',
      json: true,
    }),
  ).toEqual([
    'consumer-update',
    '/work/project',
    '--issuer',
    'dev',
    '--align',
    '--version',
    '0.236.0',
    '--install',
    '/work/install.json',
    '--json',
  ]);
});

test('a machine without the owning command is told so, and one with it runs it and returns its exit code', async () => {
  expect(await handOffApplyToOwningCommand(REQUEST, { which: () => null })).toEqual({
    status: 'no-owning-command',
  });
  const bin = await root('owning-command-');
  const stub = path.join(bin, 'devkit');
  const seen = path.join(bin, 'arguments');
  await writeFile(stub, `#!/bin/sh\nprintf '%s' "$*" > ${seen}\nexit 3\n`);
  await chmod(stub, 0o755);
  expect(
    await handOffApplyToOwningCommand(
      { ...REQUEST, issuerNode: 'node-a', json: true },
      { which: () => stub },
    ),
  ).toEqual({ status: 'handed-off', exitCode: 3 });
  expect(await readFile(seen, 'utf8')).toBe(
    'consumer-update /work/project --issuer node-a --json',
  );
});

test('the issuer node the operator wrote beside the origin profile is given, and no file gives none', async () => {
  const target = await root('origin-issuer-');
  const directory = path.dirname(consumerOriginProfilePath({ targetRoot: target }));
  await mkdir(directory, { recursive: true });
  expect(await readOriginIssuerNode({ targetRoot: target })).toBeNull();
  await writeFile(
    path.join(directory, CONSUMER_ORIGIN_ISSUER_FILE),
    JSON.stringify({ schema: 'consumer-origin-issuer/v1', issuerNode: 'node-a' }),
  );
  expect(await readOriginIssuerNode({ targetRoot: target })).toBe('node-a');
  await writeFile(
    path.join(directory, CONSUMER_ORIGIN_ISSUER_FILE),
    JSON.stringify({ issuerNode: 'node-a' }),
  );
  await expect(readOriginIssuerNode({ targetRoot: target })).rejects.toThrow(
    'consumer-origin-issuer-unreadable',
  );
});
