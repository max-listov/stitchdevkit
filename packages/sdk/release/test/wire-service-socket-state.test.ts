import { expect, test } from 'bun:test';
import { chmod, lstat, readFile, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import path from 'node:path';
import {
  spawnUnderTest,
  stopProcessGroup,
} from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { until } from '../../../../test/fixtures/until.ts';
import { mkdirExactMode } from '../../src/exact-mode-directory.ts';
import { writeFileExactMode } from '../../src/exact-mode-file.ts';
import {
  registerNodeObservationDeclaration,
  unregisterNodeServiceDeclaration,
} from '../src/node/observation/declaration.ts';
import { wireSocketState } from '../src/node/service/socket-state.ts';
import { declareWireService } from '../src/node/service/wire-service.ts';
import { createWireStand, WIRE } from './fixtures/wire-stand.ts';

const tempRoot = temporaryRoots();

test('a private listener is probed without sending application bytes and connections are closed', async () => {
  const root = await tempRoot.shortRoot('wsp-');
  await chmod(root, 0o700);
  const file = path.join(root, 's');
  let accepted = 0;
  let closed = 0;
  let bytes = 0;
  const server = createServer((socket) => {
    accepted += 1;
    socket.on('data', (data) => {
      bytes += data.length;
    });
    socket.on('close', () => {
      closed += 1;
    });
  });
  await new Promise<void>((resolve) => server.listen(file, resolve));
  await chmod(file, 0o600);
  try {
    for (let n = 0; n < 5; n += 1)
      expect(await wireSocketState(file)).toEqual({ socket: 'listening' });
    await until(() => accepted === 5 && closed === 5);
    expect(bytes).toBe(0);
    expect(await wireSocketState(`${file}-absent`)).toEqual({ socket: 'absent' });
    await chmod(root, 0o755);
    expect(await wireSocketState(file)).toEqual({ socket: 'not-private' });
    await chmod(root, 0o700);
    await symlink(file, `${file}-alias`);
    expect(await wireSocketState(`${file}-alias`)).toEqual({ socket: 'not-private' });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('a socket left by a killed process is stale rather than listening', async () => {
  const root = await tempRoot.shortRoot('wsk-');
  await chmod(root, 0o700);
  const file = path.join(root, 's');
  const ready = path.join(root, 'ready');
  const entry = path.join(root, 'listener.ts');
  await writeFile(
    entry,
    `
import { chmod, writeFile } from 'node:fs/promises';
Bun.listen({ unix: process.argv[2], socket: { data() {} } });
await chmod(process.argv[2], 0o600);
await writeFile(process.argv[3], 'ready');
`,
  );
  const child = spawnUnderTest([process.execPath, entry, file, ready], {
    stdout: 'ignore',
    stderr: 'inherit',
  });
  try {
    await until(() => Bun.file(ready).exists());
    expect(await wireSocketState(file)).toEqual({ socket: 'listening' });
    child.kill('SIGKILL');
    await child.exited;
    expect((await lstat(file)).isSocket()).toBe(true);
    expect(await wireSocketState(file)).toEqual({ socket: 'stale' });
    const f = await createWireStand();
    const candidate = await f.candidate('a'.repeat(40));
    const config = path.join(f.owned.targetRoot, 'etc/wire.json');
    const before = await readFile(config, 'utf8');
    await expect(
      declareWireService({
        ...f.owned,
        service: WIRE.id,
        descriptorFile: path.join(candidate.binding.releaseRoot, WIRE.descriptor),
        socketPath: file,
        endpointPath: WIRE.endpointPath,
        check: false,
      }),
    ).rejects.toThrow('wire-service-socket-stale');
    expect(await readFile(config, 'utf8')).toBe(before);
  } finally {
    await stopProcessGroup(child);
  }
});

test('an inaccessible socket is unavailable when the kernel refuses access', async () => {
  const root = await tempRoot.shortRoot('wsa-');
  const privateRoot = path.join(root, 'private');
  await mkdirExactMode(privateRoot, { mode: 0o700, recursive: false });
  const file = path.join(privateRoot, 's');
  const server = createServer((socket) => socket.end());
  await new Promise<void>((resolve) => server.listen(file, resolve));
  await chmod(file, 0o600);
  await chmod(privateRoot, 0);
  try {
    const answer = await wireSocketState(file);
    if (process.getuid?.() === 0) expect(answer.socket).toBe('listening');
    else expect(answer).toMatchObject({ socket: 'unavailable', socketReason: 'EACCES' });
  } finally {
    await chmod(privateRoot, 0o700);
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('withdrawing a declaration preserves existing configuration key order', async () => {
  const root = await tempRoot('wire-config-order-');
  const file = path.join(root, 'node.json');
  const original = `${JSON.stringify(
    {
      before: { keep: 1 },
      services: { before: true, descriptors: ['/existing.json'], after: true },
      after: { keep: 2 },
    },
    null,
    2,
  )}\n`;
  await writeFileExactMode(file, original, { mode: 0o600 });
  const input = { nodeConfigFile: file, declarationPath: '/fixture.json' };
  await registerNodeObservationDeclaration(input);
  const listed = await readFile(file, 'utf8');
  expect(Object.keys(JSON.parse(listed))).toEqual(['before', 'services', 'after']);
  expect(Object.keys(JSON.parse(listed).services)).toEqual([
    'before',
    'descriptors',
    'after',
  ]);
  await unregisterNodeServiceDeclaration(input);
  expect(await readFile(file, 'utf8')).toBe(original);
  const metadata = await lstat(file);
  await unregisterNodeServiceDeclaration(input);
  expect((await lstat(file)).mtimeMs).toBe(metadata.mtimeMs);
});
