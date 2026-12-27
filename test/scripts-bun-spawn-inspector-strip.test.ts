import { describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { chmod, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { runFiniteCommand } from '../packages/sdk/src/command.ts';
import { resolveDevDeliveryPaths } from '../scripts/dev-delivery/local-node.ts';
import { runRemoteDevDeliveryCli } from '../scripts/dev-delivery/remote-cli.ts';
import { buildSshRemoteRunner } from '../scripts/dev-delivery/ssh-scripts.ts';
import { readGateRuntime } from '../scripts/gate-runtime.ts';
import { takeGateSnapshot } from '../scripts/gate-snapshot.ts';
import {
  runPackagedCommand,
  withPackagedEnvironment,
} from '../scripts/packaged-command.ts';
import { runSmokeOutcome } from '../scripts/packaged-consumer-smoke-host.ts';
import { git } from './fixtures/git.ts';
import { requireProcess } from './fixtures/run-process.ts';
import { temporaryRoots } from './fixtures/temp-root.ts';

const tempRoot = temporaryRoots();

const INJECTED_INSPECTOR_ENV = {
  BUN_INSPECT: 'ws://127.0.0.1:0/devkit-test',
  BUN_INSPECT_CONNECT_TO: 'unix:///tmp/devkit-stale-inspector.sock',
  BUN_INSPECT_NOTIFY: 'unix:///tmp/devkit-inspector-notify.sock',
  BUN_INSPECT_PRELOAD: '/tmp/devkit-inspector-preload.ts',
  KEEP_ME: 'kept',
};

const CapturedInspectorEnvSchema = z.object({
  inspect: z.string().nullable(),
  connectTo: z.string().nullable(),
  notify: z.string().nullable(),
  preload: z.string().nullable(),
  kept: z.string().nullable(),
  extra: z.string().nullable().optional(),
});

interface CapturedInspectorEnv {
  inspect: string | null;
  connectTo: string | null;
  notify: string | null;
  preload: string | null;
  kept: string | null;
}

const EXPECTED_STRIPPED: CapturedInspectorEnv = {
  inspect: null,
  connectTo: null,
  notify: null,
  preload: null,
  kept: 'kept',
};

async function withTemporaryEnvironment<T>(
  overrides: Readonly<Record<string, string | undefined>>,
  action: () => Promise<T>,
): Promise<T> {
  const previous = new Map<string, { present: boolean; value: string | undefined }>();
  for (const key of Object.keys(overrides)) {
    previous.set(key, {
      present: Object.hasOwn(Bun.env, key),
      value: Bun.env[key],
    });
  }
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete Bun.env[key];
    else Bun.env[key] = value;
  }
  try {
    return await action();
  } finally {
    for (const [key, prior] of previous) {
      if (!prior.present || prior.value === undefined) delete Bun.env[key];
      else Bun.env[key] = prior.value;
    }
  }
}

async function writeEnvDumpScript(
  scriptPath: string,
  outputPath: string,
  options: { extraVar?: string; stdoutLine?: string } = {},
): Promise<void> {
  const extraExpr = options.extraVar
    ? `"$(if [ -n "$${options.extraVar}" ]; then printf '"%s"' "$${options.extraVar}"; else printf null; fi)"`
    : 'null';
  const line =
    'printf \'{"inspect":%s,"connectTo":%s,"notify":%s,"preload":%s,"kept":%s,"extra":%s}\\n\' ' +
    '"$(if [ -n "$BUN_INSPECT" ]; then printf \'"%s"\' "$BUN_INSPECT"; else printf null; fi)" ' +
    '"$(if [ -n "$BUN_INSPECT_CONNECT_TO" ]; then printf \'"%s"\' "$BUN_INSPECT_CONNECT_TO"; else printf null; fi)" ' +
    '"$(if [ -n "$BUN_INSPECT_NOTIFY" ]; then printf \'"%s"\' "$BUN_INSPECT_NOTIFY"; else printf null; fi)" ' +
    '"$(if [ -n "$BUN_INSPECT_PRELOAD" ]; then printf \'"%s"\' "$BUN_INSPECT_PRELOAD"; else printf null; fi)" ' +
    '"$(if [ -n "$KEEP_ME" ]; then printf \'"%s"\' "$KEEP_ME"; else printf null; fi)" ' +
    `${extraExpr} > ${JSON.stringify(outputPath)}`;
  const stdoutLine = options.stdoutLine
    ? `printf '%s\\n' ${JSON.stringify(options.stdoutLine)}\n`
    : '';
  await writeFile(scriptPath, `#!/bin/sh\nset -e\n${line}\n${stdoutLine}exit 0\n`);
  await chmod(scriptPath, 0o755);
}

async function readCaptured(outputPath: string) {
  return CapturedInspectorEnvSchema.parse(JSON.parse(await readFile(outputPath, 'utf8')));
}

function coreCaptured(
  parsed: z.infer<typeof CapturedInspectorEnvSchema>,
): CapturedInspectorEnv {
  return {
    inspect: parsed.inspect,
    connectTo: parsed.connectTo,
    notify: parsed.notify,
    preload: parsed.preload,
    kept: parsed.kept,
  };
}

describe('repo scripts strip inherited BUN_INSPECT* variables', () => {
  test('negative control: ambient runFiniteCommand passes BUN_INSPECT* through to children', async () => {
    const root = await tempRoot('scripts-inspector-negative-');
    const output = path.join(root, 'seen.json');
    const probe = path.join(root, 'probe.sh');
    await writeEnvDumpScript(probe, output);
    await withTemporaryEnvironment(INJECTED_INSPECTOR_ENV, async () => {
      const outcome = await runFiniteCommand({
        argv: [probe],
        environment: 'ambient',
        descendants: 'terminate-after-leader',
        output: { capture: { maxBytes: 4096 } },
        timeoutMs: 10_000,
      });
      expect(outcome.exitCode).toBe(0);
    });
    expect(coreCaptured(await readCaptured(output))).toEqual({
      inspect: INJECTED_INSPECTOR_ENV.BUN_INSPECT,
      connectTo: INJECTED_INSPECTOR_ENV.BUN_INSPECT_CONNECT_TO,
      notify: INJECTED_INSPECTOR_ENV.BUN_INSPECT_NOTIFY,
      preload: INJECTED_INSPECTOR_ENV.BUN_INSPECT_PRELOAD,
      kept: 'kept',
    });
  });

  test('readGateRuntime strips BUN_INSPECT* when probing bun --version', async () => {
    const root = await tempRoot('scripts-inspector-gate-runtime-');
    const output = path.join(root, 'seen.json');
    const bunShim = path.join(root, 'bun-shim.sh');
    await writeEnvDumpScript(bunShim, output, { stdoutLine: '1.9.9-fixture' });
    const runtime = await withTemporaryEnvironment(INJECTED_INSPECTOR_ENV, () =>
      readGateRuntime(bunShim),
    );
    expect(runtime.version).toBe('1.9.9-fixture');
    expect(coreCaptured(await readCaptured(output))).toEqual(EXPECTED_STRIPPED);
  });

  test('takeGateSnapshot strips BUN_INSPECT* from its frozen bun install child', async () => {
    const root = await tempRoot('scripts-inspector-gate-snapshot-');
    const checkout = path.join(root, 'checkout');
    const target = path.join(root, 'target');
    const output = path.join(root, 'postinstall-seen.json');
    const dumpScript = path.join(root, 'dump-env.sh');
    await mkdir(checkout, { recursive: true });
    await writeEnvDumpScript(dumpScript, output);
    await writeFile(
      path.join(checkout, 'package.json'),
      JSON.stringify({
        name: 'gate-snapshot-inspector-fixture',
        private: true,
        scripts: { postinstall: dumpScript },
      }),
    );
    await writeFile(path.join(checkout, '.gitignore'), 'node_modules\n');
    /* Negative control: an ambient bun install propagates BUN_INSPECT* into postinstall. */
    await withTemporaryEnvironment(INJECTED_INSPECTOR_ENV, async () => {
      await requireProcess([process.execPath, 'install'], checkout);
    });
    expect(coreCaptured(await readCaptured(output))).toEqual({
      inspect: INJECTED_INSPECTOR_ENV.BUN_INSPECT,
      connectTo: INJECTED_INSPECTOR_ENV.BUN_INSPECT_CONNECT_TO,
      notify: INJECTED_INSPECTOR_ENV.BUN_INSPECT_NOTIFY,
      preload: INJECTED_INSPECTOR_ENV.BUN_INSPECT_PRELOAD,
      kept: 'kept',
    });
    await rm(output, { force: true });

    await git(checkout, 'init', '-q', '-b', 'main');
    await git(checkout, 'add', '.');
    await git(
      checkout,
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.invalid',
      'commit',
      '-qm',
      'init',
    );
    const snapshot = await withTemporaryEnvironment(INJECTED_INSPECTOR_ENV, () =>
      takeGateSnapshot({ checkout, target }),
    );
    expect(snapshot.root).toBe(target);
    expect(coreCaptured(await readCaptured(output))).toEqual(EXPECTED_STRIPPED);
  }, 60_000);

  test('runPackagedCommand strips BUN_INSPECT* while preserving withPackagedEnvironment additions', async () => {
    const root = await tempRoot('scripts-inspector-packaged-cmd-');
    const output = path.join(root, 'seen.json');
    const probe = path.join(root, 'probe.sh');
    await writeEnvDumpScript(probe, output, { extraVar: 'PACKAGED_EXTRA' });
    await withTemporaryEnvironment(INJECTED_INSPECTOR_ENV, async () => {
      const outcome = await withPackagedEnvironment({ PACKAGED_EXTRA: 'added' }, () =>
        runPackagedCommand([probe], root, 10_000),
      );
      expect(outcome.exitCode).toBe(0);
    });
    const captured = await readCaptured(output);
    expect(coreCaptured(captured)).toEqual(EXPECTED_STRIPPED);
    expect(captured.extra).toBe('added');
  });

  test('runSmokeOutcome strips BUN_INSPECT* in both explicit-env and default branches', async () => {
    const root = await tempRoot('scripts-inspector-smoke-host-');
    for (const variant of [
      { name: 'default', env: undefined, expectedExtra: null },
      {
        name: 'with-env',
        env: { SMOKE_EXTRA: 'from-smoke' },
        expectedExtra: 'from-smoke',
      },
    ]) {
      const output = path.join(root, `${variant.name}-seen.json`);
      const probe = path.join(root, `${variant.name}-probe.sh`);
      await writeEnvDumpScript(probe, output, { extraVar: 'SMOKE_EXTRA' });
      const outcome = await withTemporaryEnvironment(INJECTED_INSPECTOR_ENV, () =>
        runSmokeOutcome({
          command: probe,
          args: [],
          cwd: root,
          ...(variant.env ? { env: variant.env } : {}),
        }),
      );
      expect(outcome.exitCode).toBe(0);
      const captured = await readCaptured(output);
      expect(coreCaptured(captured)).toEqual(EXPECTED_STRIPPED);
      expect(captured.extra ?? null).toBe(variant.expectedExtra);
    }
  });

  test('buildSshRemoteRunner strips BUN_INSPECT* when spawning bun build', async () => {
    const root = await tempRoot('scripts-inspector-ssh-runner-');
    const output = path.join(root, 'seen.json');
    const outFile = path.join(root, 'runner.mjs');
    const bunShim = path.join(root, 'bun-shim.sh');
    await writeEnvDumpScript(bunShim, output);
    const built = await withTemporaryEnvironment(INJECTED_INSPECTOR_ENV, () =>
      buildSshRemoteRunner({ runtime: bunShim, outputPath: outFile }),
    );
    try {
      expect(built.path).toBe(outFile);
      expect(coreCaptured(await readCaptured(output))).toEqual(EXPECTED_STRIPPED);
    } finally {
      await built.release();
    }
  });

  test('runRemoteDevDeliveryCli strips BUN_INSPECT* when invoking devkit update --json', async () => {
    const root = await tempRoot('scripts-inspector-remote-cli-');
    const targetRoot = path.join(root, 'target');
    const homeDirectory = path.join(root, 'home');
    const binDir = path.join(root, 'bin');
    const output = path.join(root, 'seen.json');
    await mkdir(homeDirectory, { recursive: true });
    await mkdir(binDir, { recursive: true });
    const { paths } = resolveDevDeliveryPaths({ targetRoot, homeDirectory });
    const devGenDir = path.join(paths.libraryRoot, '0.300.0-dev.abcdef012345');
    const currentLink = path.join(paths.libraryRoot, 'current');
    await mkdir(devGenDir, { recursive: true });
    await symlink(devGenDir, currentLink);
    const updatePayload = JSON.stringify({
      schema: 'node-update/v1',
      operationId: randomUUID(),
      status: 'current',
      mode: 'apply',
      fromVersion: null,
      target: null,
      available: null,
      observedVersion: '0.300.0',
      selfVerification: 'not-run',
      proof: null,
      detail: 'fixture restored',
      stage: 'self-verification',
      checkedAt: new Date().toISOString(),
      elapsedMs: 1,
      transferredBytes: 0,
    });
    const devkitShim = path.join(binDir, 'devkit');
    await writeFile(
      devkitShim,
      [
        '#!/bin/sh',
        'set -e',
        'printf \'{"inspect":%s,"connectTo":%s,"notify":%s,"preload":%s,"kept":%s,"extra":%s}\\n\' ' +
          '"$(if [ -n "$BUN_INSPECT" ]; then printf \'"%s"\' "$BUN_INSPECT"; else printf null; fi)" ' +
          '"$(if [ -n "$BUN_INSPECT_CONNECT_TO" ]; then printf \'"%s"\' "$BUN_INSPECT_CONNECT_TO"; else printf null; fi)" ' +
          '"$(if [ -n "$BUN_INSPECT_NOTIFY" ]; then printf \'"%s"\' "$BUN_INSPECT_NOTIFY"; else printf null; fi)" ' +
          '"$(if [ -n "$BUN_INSPECT_PRELOAD" ]; then printf \'"%s"\' "$BUN_INSPECT_PRELOAD"; else printf null; fi)" ' +
          '"$(if [ -n "$KEEP_ME" ]; then printf \'"%s"\' "$KEEP_ME"; else printf null; fi)" ' +
          '"$(if [ -n "$DEVKIT_NODE_ROOT" ]; then printf \'"%s"\' "$DEVKIT_NODE_ROOT"; else printf null; fi)" ' +
          `> ${JSON.stringify(output)}`,
        `rm -f ${JSON.stringify(currentLink)}`,
        `printf '%s\\n' ${JSON.stringify(updatePayload)}`,
        'exit 0',
        '',
      ].join('\n'),
    );
    await chmod(devkitShim, 0o755);
    const currentPath = Bun.env.PATH ?? '';
    const outcome = await withTemporaryEnvironment(
      {
        ...INJECTED_INSPECTOR_ENV,
        PATH: `${binDir}${path.delimiter}${currentPath}`,
      },
      () =>
        runRemoteDevDeliveryCli([
          'restore',
          '--target-root',
          targetRoot,
          '--home-directory',
          homeDirectory,
        ]),
    );
    expect(outcome.status).toBe('restored');
    const captured = await readCaptured(output);
    expect(coreCaptured(captured)).toEqual(EXPECTED_STRIPPED);
    expect(captured.extra).toBe(path.resolve(targetRoot));
  });
});
