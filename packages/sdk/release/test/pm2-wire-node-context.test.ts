import { expect, test } from 'bun:test';
import { chmod, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import path from 'node:path';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import {
  generationWireServices,
  prepareWireServiceSocket,
} from '../src/node/service/wire-service-generation.ts';
import { createWireStand } from './fixtures/pm2-wire-stand.ts';

test('default node driver binds profile, service files and config to one rooted node and refuses a mixed context', async () => {
  const f = await createWireStand();
  const a = await f.candidate('a'.repeat(40));
  const [binding] = await generationWireServices(a.context, 'fixture-api', a.binding);
  if (!binding) throw new Error('Binding missing');
  await prepareWireServiceSocket(binding);
  const server = createServer((connection) => connection.end());
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(binding.socketPath, resolve);
  });
  await chmod(binding.socketPath, 0o600);
  const file = path.join(f.root, 'node-context.json');
  await writeFile(
    file,
    JSON.stringify({
      profileFile: f.owned.paths.profileFile,
      stateRoot: a.context.stateRoot,
      binding: a.binding,
    }),
  );
  try {
    const args: [string, ...string[]] = [
      process.execPath,
      path.join(import.meta.dir, 'fixtures/pm2-wire-node-context.fixture.ts'),
      file,
    ];
    const positive = await runProcess(args, process.cwd(), {
      environmentWith: { DEVKIT_NODE_ROOT: f.owned.targetRoot },
      timeoutMs: 15000,
    });
    if (positive.exitCode !== 0) throw new Error(positive.stderr);
    expect(positive.stdout).toContain('SCOPED_NODE_WIRE_VERIFIED');
    const before = await readFile(path.join(f.owned.targetRoot, 'etc/wire.json'), 'utf8');
    const negative = await runProcess(args, process.cwd(), {
      environmentWith: { DEVKIT_NODE_ROOT: f.root },
      timeoutMs: 15000,
    });
    expect(negative.exitCode).not.toBe(0);
    expect(negative.stderr).toContain('wire-service-node-context-mismatch');
    expect(await readFile(path.join(f.owned.targetRoot, 'etc/wire.json'), 'utf8')).toBe(
      before,
    );
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}, 35000);
