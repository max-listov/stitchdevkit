import { afterEach, beforeAll } from 'bun:test';
import { generateKeyPairSync } from 'node:crypto';
import { chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import {
  spawnUnderTest,
  stopProcessGroup,
  streamText,
} from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { until, untilModulePath } from '../../../../test/fixtures/until.ts';
import { ConsumerUpdateLeaseSchema } from '../../src/consumer-update/owner-contract.ts';
import {
  createNativeOwnerFixture,
  createNativeOwnerInputs,
  type NativeOwnerFixtureOptions,
} from './consumer-owner.ts';

type RunningOptions = {
  admissionWaitMs?: number;
  firstAdoption?: 'declared' | 'undeclared';
  /** The suite the consumer runs before the update; an older one than 0.196.0 can still have a mkdir-lock updater. */
  installedVersion?: string;
  target?: NativeOwnerFixtureOptions['target'];
  requestVersion?: string;
  poisonWorkerPath?: boolean;
  controllerFlags?: string[];
};

export function nativeOwnerHarness() {
  const settlements: Array<() => Promise<void>> = [];

  afterEach(async () => {
    for (const settle of settlements.splice(0)) await settle();
  });

  const tempRoot = temporaryRoots();

  const fileRoot = temporaryRoots({ lifetime: 'file' });

  let inputs: Awaited<ReturnType<typeof createNativeOwnerInputs>>;

  beforeAll(async () => {
    inputs = await createNativeOwnerInputs(await fileRoot('native-owner-inputs-'));
  });

  async function prepared(options: RunningOptions = {}) {
    const root = await tempRoot('consumer-native-owner-');
    const keys = generateKeyPairSync('ed25519', {
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      publicKeyEncoding: { type: 'spki', format: 'pem' },
    });
    const fixture = await createNativeOwnerFixture(root, keys.privateKey, {
      ...options,
      inputs,
    });
    await mkdir(path.join(root, 'tmp'));
    return { ...fixture, root };
  }

  async function running(options: RunningOptions = {}) {
    return launch(await prepared(options), options);
  }

  async function launch(
    fixture: Awaited<ReturnType<typeof prepared>>,
    options: RunningOptions = {},
  ) {
    const { root } = fixture;
    for (const stale of [
      'ready.json',
      'control.json',
      'refusal.json',
      'observation.json',
    ])
      await rm(path.join(root, stale), { force: true });
    const forgedBin = path.join(root, 'forged-bin');
    const forgedMarker = path.join(root, 'forged-bun-used');
    if (options.poisonWorkerPath) {
      await mkdir(forgedBin);
      await writeFile(
        path.join(forgedBin, 'bun'),
        '#!/bin/sh\ntouch "$PWD/../forged-bun-used"\nexit 0\n',
      );
      await chmod(path.join(forgedBin, 'bun'), 0o755);
    }
    const parent = spawnUnderTest(
      [
        fixture.controllerBin,
        'consumer-update',
        fixture.consumerRoot,
        '--issuer',
        'test-issuer',
        '--json',
        ...(options.controllerFlags ?? []),
      ],
      {
        cwd: fixture.consumerRoot,
        stdout: 'pipe',
        stderr: 'pipe',
        // The launcher stages a suite by its digest in the temporary directory: one a test owns keeps the files of one test from being removed under another that stages the same bytes.
        env: {
          ...Bun.env,
          TMPDIR: path.join(root, 'tmp'),
          ...(options.poisonWorkerPath
            ? { PATH: `${forgedBin}:${Bun.env.PATH ?? ''}` }
            : {}),
        },
      },
    );
    const stdout = streamText(parent.stdout);
    const stderr = streamText(parent.stderr);
    settlements.push(async () => {
      if (parent.exitCode === null) parent.kill('SIGTERM');
      await parent.exited;
      await stopProcessGroup(parent);
    });
    let ready: unknown;
    await until(
      async () => {
        ready = await Bun.file(path.join(root, 'ready.json'))
          .json()
          .catch(() => null);
        if (ready) return true;
        if (parent.exitCode !== null)
          throw new Error(`Native parent exited early: ${await stderr}`);
        return false;
      },
      60_000,
      'the native parent published readiness',
    ).catch(async (cause: unknown) => {
      parent.kill('SIGTERM');
      await parent.exited;
      throw new Error(`Native parent did not publish readiness: ${await stderr}`, {
        cause,
      });
    });
    const parsed = z
      .object({
        launchId: z.uuid(),
        lease: ConsumerUpdateLeaseSchema,
        staging: z.string(),
      })
      .parse(ready);
    return {
      ...fixture,
      root,
      parent,
      forgedMarker,
      ready: parsed,
      async finish(mode: string) {
        await writeFile(path.join(root, 'control.json'), JSON.stringify({ mode }));
        const exit = await parent.exited;
        if (exit !== 0) throw new Error(`Native parent failed: ${await stderr}`);
        return z
          .object({
            code: z.number(),
            stdout: z.string(),
            stderr: z.string(),
            terminalPhase: z.string().optional(),
          })
          .parse(JSON.parse(await stdout));
      },
    };
  }

  async function parkInstallation(consumerRoot: string) {
    const packagePath = path.join(consumerRoot, 'package.json');
    const marker = path.join(consumerRoot, 'install-pids');
    const metadata = JSON.parse(await readFile(packagePath, 'utf8'));
    /* A reader can act as soon as the name exists. Publish both PIDs in one rename. */
    await writeFile(
      path.join(consumerRoot, 'install-wait.ts'),
      `import { rename } from 'node:fs/promises';
import { until } from ${JSON.stringify(untilModulePath)};
const pending = 'install-pids.' + process.pid;
await Bun.write(pending, JSON.stringify([process.pid, process.ppid]));
await rename(pending, 'install-pids');
await until(() => Bun.file('install-release').exists(), 60_000, 'installation released');
`,
    );
    metadata.scripts.postinstall = 'bun ./install-wait.ts';
    await writeFile(packagePath, JSON.stringify(metadata));
    return {
      async wait(parent: Pick<Bun.Subprocess, 'exitCode'>) {
        await until(
          async () => (await Bun.file(marker).exists()) || parent.exitCode !== null,
          60_000,
          'the install published both PIDs or the parent exited',
        );
        if (!(await Bun.file(marker).exists())) return null;
        const pid = z.number().int().gt(1);
        return z.tuple([pid, pid]).parse(await Bun.file(marker).json());
      },
      release: () => writeFile(path.join(consumerRoot, 'install-release'), 'yes'),
    };
  }

  const alive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  return { tempRoot, prepared, running, launch, parkInstallation, alive };
}
