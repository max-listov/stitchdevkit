import path from 'node:path';
import { z } from 'zod';
import {
  buildTrafficSwitchBinary,
  requireHostTrafficSwitchArchitecture,
} from '../../scripts/traffic-switch.ts';
import { spawnUnderTest } from './run-process.ts';

/**
 * Builds the switch from its source into `root` with the repository's pinned Go toolchain
 * (`scripts/go-toolchain.ts`), for this host's architecture. The toolchain and Go's build cache
 * are the run's, named for the user, so no run reads a cache another user wrote.
 */
export async function buildTrafficSwitch(
  root: string,
  version = 'test',
): Promise<string> {
  return await buildTrafficSwitchBinary({
    version,
    arch: requireHostTrafficSwitchArchitecture(),
    output: path.join(root, 'devkit-switch'),
  });
}

/** The part of the switch's first log line a test reads: the address it bound. */
const StartLineSchema = z.object({ event: z.literal('start'), listen: z.string() });

/** A switch started on a free loopback port, with the address it reported. */
export interface StartedTrafficSwitch {
  readonly process: ReturnType<typeof spawnUnderTest<'ignore', 'pipe', 'pipe'>>;
  readonly address: string;
  readonly controlSocket: string;
  readonly statePath: string;
}

/**
 * Starts the built switch without systemd (`--listen 127.0.0.1:0`) and reads the address it bound
 * from its first log line.
 */
export async function startTrafficSwitch(
  binary: string,
  root: string,
): Promise<StartedTrafficSwitch> {
  const controlSocket = path.join(root, 'control.sock');
  const statePath = path.join(root, 'state.json');
  const child = spawnUnderTest(
    [
      binary,
      '--listen',
      '127.0.0.1:0',
      '--control',
      controlSocket,
      '--state',
      statePath,
      '--shutdown-timeout',
      '5s',
    ],
    { stdout: 'pipe', stderr: 'pipe' },
  );
  const reader = child.stdout.getReader();
  const decoder = new TextDecoder();
  let text = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) throw new Error(`the switch exited before it started: ${text}`);
    text += decoder.decode(value, { stream: true });
    const line = text.split('\n').find((entry) => entry.includes('"event":"start"'));
    if (line) {
      reader.releaseLock();
      const started = StartLineSchema.parse(JSON.parse(line));
      return { process: child, address: started.listen, controlSocket, statePath };
    }
  }
}
