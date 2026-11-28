import { expect, test } from 'bun:test';
import { mkdir, realpath, symlink } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import { assertSupportedControllerInvocation } from '../src/consumer-update/owner-invocation.ts';

const tempRoot = temporaryRoots();

async function fixture() {
  const scratch = await tempRoot('consumer-invocation-');
  const root = path.join(scratch, 'consumer');
  const other = path.join(scratch, 'other');
  const alias = path.join(scratch, 'alias');
  await mkdir(root);
  await mkdir(other);
  await symlink(root, alias);
  const canonical = await realpath(root);
  return {
    root,
    other,
    alias,
    raw(argv: string[]) {
      return assertSupportedControllerInvocation(
        { argv: ['/usr/local/bin/devkit', ...argv], cwd: scratch },
        canonical,
        'dev',
      );
    },
    invoke(args: string[], command = 'consumer-update') {
      return assertSupportedControllerInvocation(
        { argv: ['/usr/local/bin/devkit', command, ...args], cwd: scratch },
        canonical,
        'dev',
      );
    },
  };
}

for (const flags of [[], ['--check', 'false'], ['--check=false'], ['--no-check']]) {
  test(`native apply accepts the public boolean grammar: ${flags.join(' ') || 'default'}`, async () => {
    const input = await fixture();
    await expect(
      input.invoke([input.root, '--issuer', 'dev', '--json', ...flags]),
    ).resolves.toBeUndefined();
  });
}

test('native invocation accepts interleaved, equals and named input using the public parser', async () => {
  const input = await fixture();
  await expect(
    input.invoke(['--check=false', '--issuer=dev', '--json', input.root]),
  ).resolves.toBeUndefined();
  await expect(
    input.invoke(['--issuer=dev', '--root', input.root, '--quiet', '--json']),
  ).resolves.toBeUndefined();
});

test('native invocation binds a relative or symlink root to the actual canonical consumer', async () => {
  const input = await fixture();
  await expect(input.invoke(['consumer', '--issuer', 'dev'])).resolves.toBeUndefined();
  await expect(input.invoke([input.alias, '--issuer', 'dev'])).resolves.toBeUndefined();
  await expect(input.invoke([input.other, '--issuer', 'dev'])).rejects.toThrow(
    'complete invocation refused',
  );
});

for (const flags of [
  ['--check', 'true'],
  ['--check'],
  ['--dry-run'],
  ['--help'],
  ['--issuer', 'other'],
  ['--issuer', 'dev'],
  ['--check=false', '--check=false'],
  ['--check', 'true', '--check', 'false'],
  ['--check', 'false', '--check', 'false'],
  ['--no-check', '--no-check'],
  ['--check=false', '--check'],
  ['--check', '--check=false'],
  ['--check=false', '--no-check'],
  ['--unexpected', 'value'],
  ['--check', 'not-a-boolean'],
  ['unexpected-positional'],
  ['--wait'],
  ['--wait-timeout', '1'],
  ['--output-dir', '/tmp/example'],
  ['--table'],
]) {
  test(`native mutating proof refuses preview or malformed invocation: ${flags.join(' ')}`, async () => {
    const input = await fixture();
    await expect(
      input.invoke([input.root, '--issuer', 'dev', ...flags]),
    ).rejects.toThrow();
  });
}

test('native routing accepts leading presentation globals and refuses help/version or another command', async () => {
  const input = await fixture();
  for (const global of ['--json', '--quiet'])
    await expect(
      input.raw([
        global,
        'consumer-update',
        input.root,
        '--issuer',
        'dev',
        '--check=false',
      ]),
    ).resolves.toBeUndefined();
  for (const global of ['--help', '--version'])
    await expect(
      input.raw([global, 'consumer-update', input.root, '--issuer', 'dev']),
    ).rejects.toThrow();
  await expect(input.raw([input.root, '--issuer', 'dev'])).rejects.toThrow();
});

test('native invocation refuses another selected issuer, missing inputs and another command', async () => {
  const input = await fixture();
  await expect(input.invoke([input.root, '--issuer', 'other'])).rejects.toThrow(
    'complete invocation refused',
  );
  /* The issuer is the machine's own node unless another is named, so omitting it is a complete invocation. */
  await expect(input.invoke([input.root])).resolves.toBeUndefined();
  await expect(input.invoke(['--issuer', 'dev'])).rejects.toThrow();
  await expect(input.invoke([input.root, '--issuer', 'dev'], 'update')).rejects.toThrow(
    'installed owning command',
  );
});

test('the proof reads `--help=false` and a line without a command the way the devkit CLI does', async () => {
  const input = await fixture();
  await expect(
    input.invoke([input.root, '--issuer', 'dev', '--help=false']),
  ).resolves.toBeUndefined();
  /* With no command the devkit CLI runs `status`, which is not the owning command. */
  await expect(input.raw(['--issuer', 'dev'])).rejects.toThrow(
    'is not the installed owning command',
  );
});
