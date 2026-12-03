import { describe, expect, test } from 'bun:test';
import { chmod, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import {
  createEpochNodeClient,
  EpochNodeRefusal,
  EpochRemoteError,
  sshEpochTransport,
} from '../src/epochs/remote.ts';
import { identity } from './epochs-host-fixture.ts';

const tempRoot = temporaryRoots();

const SUBJECT_ANSWER = {
  schema: 'node-epoch-subject/v1',
  identity,
  releaseSha: 'a'.repeat(40),
  activatedAt: '2026-10-01T00:00:00.000Z',
  hostTime: '2026-10-05T00:00:00.000Z',
};

/** An `ssh` that records its argv and then behaves as the script body says. */
async function fakeSsh(body: string, options: { timeoutMs?: number } = {}) {
  const root = await tempRoot('epochs-ssh-');
  const ssh = path.join(root, 'ssh');
  const record = path.join(root, 'argv');
  await writeFile(
    ssh,
    `#!/bin/sh\nfor a in "$@"; do printf '%s\\n' "$a" >> '${record}'; done\n${body}\n`,
  );
  await chmod(ssh, 0o755);
  const client = createEpochNodeClient({
    identity,
    extraLogs: [],
    transport: sshEpochTransport({
      target: { sshHost: 'node-a' },
      cwd: root,
      ssh,
      ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}),
    }),
  });
  return {
    client,
    argv: async () => (await readFile(record, 'utf8')).trimEnd().split('\n'),
  };
}

describe('the ssh transport', () => {
  test('sends one quoted command and reads one validated response', async () => {
    const { client, argv } = await fakeSsh(`echo '${JSON.stringify(SUBJECT_ANSWER)}'`);
    expect((await client.subject()).releaseSha).toBe('a'.repeat(40));
    const sent = await argv();
    /* `--` ends the options, so a host name that starts with `-` cannot be read as one. */
    const options = sent.slice(0, -3);
    expect(sent.slice(-3, -1)).toEqual(['--', 'node-a']);
    expect(
      options.filter((_, index) => index % 2 === 0).every((flag) => flag === '-o'),
    ).toBe(true);
    expect(options.filter((_, index) => index % 2 === 1)).toEqual(
      expect.arrayContaining([
        'BatchMode=yes',
        'ConnectTimeout=20',
        'ForwardAgent=no',
        'ClearAllForwardings=yes',
        'GSSAPIDelegateCredentials=no',
        'Tunnel=no',
      ]),
    );
    expect(sent.at(-1)).toBe(
      `'node-epoch' 'subject' '--identity' '${JSON.stringify(identity)}' '--json'`,
    );
  });

  test('a refusal arrives as a typed error with the node code, whatever the exit status', async () => {
    const refusal = {
      schema: 'node-epoch-refusal/v1',
      code: 'epoch-requires-root',
      detail: 'node-epoch runs as root on the node',
    };
    const { client } = await fakeSsh(`echo '${JSON.stringify(refusal)}'; exit 1`);
    const error = await client.subject().catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(EpochNodeRefusal);
    expect(error).toMatchObject({ code: 'epoch-requires-root' });
  });

  test('output that is not a response is malformed, whether it is text or a wrong shape', async () => {
    for (const body of [
      `echo 'welcome to the node'`,
      `echo '{"schema":"node-epoch-subject/v1"}'`,
    ]) {
      const { client } = await fakeSsh(body);
      const error = await client.subject().catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(EpochRemoteError);
      expect(error).toMatchObject({ code: 'malformed-response' });
    }
  });

  test('an answer to another operation is refused: the client insists on the shape it asked for', async () => {
    const { client } = await fakeSsh(
      `echo '${JSON.stringify({ schema: 'node-epoch-baseline/v1', baseline: null })}'`,
    );
    const error = await client.subject().catch((caught: unknown) => caught);
    expect(error).toMatchObject({ code: 'malformed-response' });
    expect(String(error)).toContain('subject was answered with node-epoch-baseline/v1');
  });

  test('a node that does not answer in time is a timeout, and the call does not hang', async () => {
    const { client } = await fakeSsh('sleep 5', { timeoutMs: 300 });
    const started = Date.now();
    const error = await client.subject().catch((caught: unknown) => caught);
    expect(error).toMatchObject({ code: 'node-timeout' });
    expect(Date.now() - started).toBeLessThan(4000);
  });

  test('a failed ssh keeps its stderr for the operator', async () => {
    const { client } = await fakeSsh(
      `echo 'Permission denied (publickey).' >&2; exit 255`,
    );
    const error = await client.subject().catch((caught: unknown) => caught);
    expect(error).toMatchObject({ code: 'node-unreachable' });
    expect(String(error)).toContain('exited 255');
    expect(String(error)).toContain('Permission denied');
  });

  test('an answer past the output cap is refused as too large', async () => {
    const { client } = await fakeSsh(`head -c 9000000 /dev/zero | tr '\\0' 'a'`);
    const error = await client.subject().catch((caught: unknown) => caught);
    expect(error).toMatchObject({ code: 'node-output-too-large' });
  });
});
