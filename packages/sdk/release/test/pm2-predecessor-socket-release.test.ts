import { expect } from 'bun:test';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { nativeScopeCommand } from '../../../../test/fixtures/linux-cgroup.ts';
import {
  missingFrom,
  needs,
  testRequiring,
} from '../../../../test/fixtures/native-required.ts';
import {
  spawnUnderTest,
  stopProcessGroup,
} from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { until } from '../../../../test/fixtures/until.ts';
import {
  assertPm2PredecessorResourcesReleased,
  capturePm2PredecessorResources,
} from '../src/adapters/pm2-predecessor-resources.ts';
import { readListeningPortInodes } from '../src/node/local-port-ownership.ts';

const nativeTest = testRequiring(
  missingFrom(needs.linux(), needs.root(), needs.command('python3')),
);
const roots = temporaryRoots();
const ReadySchema = z.strictObject({
  pid: z.number().int().positive(),
  port: z.number().int().positive(),
});

nativeTest(
  'a captured listening socket held outside the stopped group still refuses release',
  async () => {
    const root = await roots('pm2-retained-socket-');
    const readyFile = path.join(root, 'ready.json');
    const script = path.join(root, 'broker.py');
    await writeFile(
      script,
      `
import json, os, signal, socket
listener = socket.socket()
listener.bind(('127.0.0.1', 0))
listener.listen()
pid = os.fork()
if pid == 0:
    os.setsid()
    with open(${JSON.stringify(`${readyFile}.partial`)}, 'w') as f:
        json.dump({'pid': os.getpid(), 'port': listener.getsockname()[1]}, f)
    os.rename(${JSON.stringify(`${readyFile}.partial`)}, ${JSON.stringify(readyFile)})
    signal.pause()
else:
    def stop(signum, frame):
        raise SystemExit(0)
    signal.signal(signal.SIGTERM, stop)
    try:
        os.waitpid(pid, 0)
        signal.pause()
    finally:
        try:
            os.kill(pid, signal.SIGTERM)
        except ProcessLookupError:
            pass
        try:
            os.waitpid(pid, 0)
        except ChildProcessError:
            pass
`,
    );
    const broker = spawnUnderTest(
      await nativeScopeCommand(
        [
          process.execPath,
          '-e',
          `process.exit(await Bun.spawn(['python3',${JSON.stringify(script)}],{stdin:'ignore',stdout:'inherit',stderr:'inherit'}).exited)`,
        ],
        root,
      ),
      {
        stdout: 'ignore',
        stderr: 'inherit',
      },
    );
    try {
      await until(
        () => Bun.file(readyFile).exists(),
        5000,
        'the predecessor inherited its listener',
      );
      const ready = ReadySchema.parse(JSON.parse(await readFile(readyFile, 'utf8')));
      const proof = await capturePm2PredecessorResources(ready.pid);
      expect(proof.listeners.map((one) => one.port)).toContain(ready.port);
      process.kill(ready.pid, 'SIGTERM');
      await until(
        async () => !(await Bun.file(`/proc/${ready.pid}/stat`).exists()),
        5000,
        'the broker reaped its predecessor',
      );
      const remaining = await readListeningPortInodes(ready.port);
      expect(proof.listeners.some((one) => remaining.includes(one.inode))).toBe(true);
      await expect(assertPm2PredecessorResourcesReleased(proof)).rejects.toThrow(
        'listener-still-present',
      );
      expect(await readListeningPortInodes(ready.port)).toEqual(remaining);
      await stopProcessGroup(broker);
      expect(
        (await assertPm2PredecessorResourcesReleased(proof)).listenersRemaining,
      ).toBe(0);
    } finally {
      await stopProcessGroup(broker);
    }
  },
  15000,
);
