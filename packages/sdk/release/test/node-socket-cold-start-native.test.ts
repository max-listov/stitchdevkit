import { expect } from 'bun:test';
import { chmod, mkdir, unlink } from 'node:fs/promises';
import { createServer } from 'node:net';
import path from 'node:path';
import {
  missingFrom,
  needs,
  testRequiring,
} from '../../../../test/fixtures/native-required.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { commandText, runFiniteCommand } from '../../src/command.ts';

const roots = temporaryRoots();

testRequiring(missingFrom(needs.linux(), needs.root(), needs.systemd()))(
  'a read-only sandbox starts before a socket exists, connects after recreation and retains DAC refusal',
  async () => {
    const root = await roots.under('/run', 'devkit-socket-');
    await chmod(root, 0o755);
    const socket = path.join(root, 'metrics.sock');
    const state = path.join(root, 'state');
    await mkdir(state);
    const run = async (argv: string[], user = 'root', mountSocket = false) =>
      runFiniteCommand({
        argv: [
          'systemd-run',
          '--quiet',
          '--wait',
          '--pipe',
          '--collect',
          `--unit=devkit-socket-${crypto.randomUUID()}`,
          '-p',
          'ProtectSystem=strict',
          '-p',
          'PrivateTmp=true',
          '-p',
          'NoNewPrivileges=true',
          '-p',
          `User=${user}`,
          '-p',
          `ReadWritePaths=${state}`,
          ...(mountSocket ? ['-p', `ReadWritePaths=${socket}`] : []),
          ...argv,
        ],
        cwd: '/',
        environment: 'ambient',
        descendants: 'terminate-after-leader',
        output: { capture: { maxBytes: 32 * 1024 } },
        timeoutMs: 15_000,
      });
    expect((await run(['/bin/true'])).exitCode).toBe(0);
    expect((await run(['/bin/true'], 'root', true)).exitCode).not.toBe(0);
    const connect = [
      '/usr/bin/python3',
      '-c',
      'import socket,sys; s=socket.socket(socket.AF_UNIX); s.connect(sys.argv[1]); print(s.recv(64).decode())',
      socket,
    ];
    for (const epoch of ['first-inode', 'replacement-inode']) {
      const server = createServer((client) => client.end(epoch));
      await new Promise<void>((resolve) => server.listen(socket, resolve));
      await chmod(socket, 0o600);
      try {
        const allowed = await run(connect);
        expect(allowed.exitCode, commandText(allowed, 'stderr', { trim: true })).toBe(0);
        expect(commandText(allowed, 'stdout', { trim: true })).toBe(epoch);
        const denied = await run(connect, 'nobody');
        expect(denied.exitCode).not.toBe(0);
        expect(commandText(denied, 'stderr', { trim: true })).toContain(
          'Permission denied',
        );
      } finally {
        await new Promise<void>((resolve, reject) =>
          server.close((error) => (error ? reject(error) : resolve())),
        );
        await unlink(socket).catch((error: unknown) => {
          if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT'))
            throw error;
        });
      }
    }
  },
  45_000,
);
