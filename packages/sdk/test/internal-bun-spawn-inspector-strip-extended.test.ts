import { describe, expect, test } from 'bun:test';
import { createHash, randomUUID } from 'node:crypto';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import {
  acceptLauncher,
  runGuardedLauncher,
} from '../release/src/artifact/launcher-guardian.ts';
import type { DevStandRoleDeclaration } from '../release/src/node/dev-stands/contract.ts';
import { wakeDevStand } from '../release/src/node/dev-stands/park-wake.ts';
import {
  startPidfileRole,
  stopPidfileRole,
} from '../release/src/node/dev-stands/pidfile-role.ts';
import { resolveKitWireService } from '../release/src/node/service/wire-kit-declaration.ts';
import { RUNTIME_OUTPUTS } from '../release/src/runtime/artifact.ts';
import { runFiniteCommand } from '../src/command.ts';
import { handOffApplyToOwningCommand } from '../src/consumer-update/owner-handoff.ts';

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
  phaseFile: z.string().nullable().optional(),
  refusalFile: z.string().nullable().optional(),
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
  options: { extraVar?: string; launcherVars?: boolean; tail?: string } = {},
): Promise<void> {
  const extraExpr = options.extraVar
    ? `"$(if [ -n "$${options.extraVar}" ]; then printf '"%s"' "$${options.extraVar}"; else printf null; fi)"`
    : 'null';
  const phaseExpr = options.launcherVars
    ? `"$(if [ -n "$DEVKIT_RELEASE_LAUNCHER_PHASE_FILE" ]; then printf '"%s"' "$DEVKIT_RELEASE_LAUNCHER_PHASE_FILE"; else printf null; fi)"`
    : 'null';
  const refusalExpr = options.launcherVars
    ? `"$(if [ -n "$DEVKIT_RELEASE_LAUNCHER_REFUSAL_FILE" ]; then printf '"%s"' "$DEVKIT_RELEASE_LAUNCHER_REFUSAL_FILE"; else printf null; fi)"`
    : 'null';
  const line =
    'printf \'{"inspect":%s,"connectTo":%s,"notify":%s,"preload":%s,"kept":%s,"extra":%s,"phaseFile":%s,"refusalFile":%s}\\n\' ' +
    '"$(if [ -n "$BUN_INSPECT" ]; then printf \'"%s"\' "$BUN_INSPECT"; else printf null; fi)" ' +
    '"$(if [ -n "$BUN_INSPECT_CONNECT_TO" ]; then printf \'"%s"\' "$BUN_INSPECT_CONNECT_TO"; else printf null; fi)" ' +
    '"$(if [ -n "$BUN_INSPECT_NOTIFY" ]; then printf \'"%s"\' "$BUN_INSPECT_NOTIFY"; else printf null; fi)" ' +
    '"$(if [ -n "$BUN_INSPECT_PRELOAD" ]; then printf \'"%s"\' "$BUN_INSPECT_PRELOAD"; else printf null; fi)" ' +
    '"$(if [ -n "$KEEP_ME" ]; then printf \'"%s"\' "$KEEP_ME"; else printf null; fi)" ' +
    `${extraExpr} ${phaseExpr} ${refusalExpr} > ${JSON.stringify(outputPath)}`;
  await writeFile(
    scriptPath,
    `#!/bin/sh\nset -e\n${line}\n${options.tail ?? 'exit 0'}\n`,
  );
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

describe('shipped SDK spawns strip inherited BUN_INSPECT* variables (extended)', () => {
  test('negative control: ambient runFiniteCommand passes BUN_INSPECT* through to children', async () => {
    const root = await tempRoot('inspector-ext-negative-');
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

  test('handOffApplyToOwningCommand strips BUN_INSPECT* while preserving ambient non-inspector env', async () => {
    const root = await tempRoot('inspector-owner-handoff-');
    const output = path.join(root, 'seen.json');
    const devkitShim = path.join(root, 'devkit.sh');
    await writeEnvDumpScript(devkitShim, output);
    const outcome = await withTemporaryEnvironment(INJECTED_INSPECTOR_ENV, () =>
      handOffApplyToOwningCommand(
        {
          consumerRoot: root,
          issuerNode: null,
          align: false,
          tag: null,
          installFile: null,
          json: false,
        },
        { which: () => devkitShim },
      ),
    );
    expect(outcome).toEqual({ status: 'handed-off', exitCode: 0 });
    expect(coreCaptured(await readCaptured(output))).toEqual(EXPECTED_STRIPPED);
  });

  test('resolveKitWireService strips BUN_INSPECT* when executing the kit descriptor command', async () => {
    const root = await tempRoot('inspector-wire-kit-');
    const kitRoot = path.join(root, 'node_modules', 'fixture-kit');
    const descriptorRoot = path.join(root, 'stand');
    const output = path.join(root, 'seen.json');
    await mkdir(path.join(kitRoot, 'bin'), { recursive: true });
    await mkdir(descriptorRoot, { recursive: true });
    const descriptorJson = JSON.stringify({
      service: 'fixture-app.campaigns',
      revision: '1',
      maxInflight: 4,
      operations: [
        {
          id: 'status',
          path: '/status',
          effect: 'read',
          limits: { requestBytes: 1024, responseBytes: 4096, timeoutMs: 5_000 },
          response: { kind: 'unary' },
        },
      ],
    });
    await writeFile(
      path.join(kitRoot, 'bin', 'kit.js'),
      [
        "const fs = require('node:fs');",
        'const [, , verb, project, flag, out] = process.argv;',
        "if (verb !== 'descriptor' || flag !== '--out' || project !== 'fixture-app') process.exit(64);",
        `fs.writeFileSync(${JSON.stringify(output)}, JSON.stringify({`,
        '  inspect: Bun.env.BUN_INSPECT ?? null,',
        '  connectTo: Bun.env.BUN_INSPECT_CONNECT_TO ?? null,',
        '  notify: Bun.env.BUN_INSPECT_NOTIFY ?? null,',
        '  preload: Bun.env.BUN_INSPECT_PRELOAD ?? null,',
        '  kept: Bun.env.KEEP_ME ?? null,',
        '}));',
        `fs.writeFileSync(out, ${JSON.stringify(descriptorJson)});`,
        '',
      ].join('\n'),
    );
    await writeFile(
      path.join(kitRoot, 'package.json'),
      JSON.stringify({
        name: 'fixture-kit',
        version: '1.0.0',
        bin: { 'fixture-kit': './bin/kit.js' },
        stitchdevkit: {
          wireService: {
            serviceSuffix: 'campaigns',
            endpointPath: '/wire',
            socketEnvironment: 'KIT_SOCKET',
            descriptor: {
              bin: 'fixture-kit',
              args: ['descriptor', '{projectId}', '--out', '{out}'],
            },
          },
        },
      }),
    );
    const resolved = await withTemporaryEnvironment(INJECTED_INSPECTOR_ENV, () =>
      resolveKitWireService({
        kit: 'fixture-kit',
        project: 'fixture-app',
        from: root,
        descriptorRoot,
        socket: '/run/fixture.sock',
        environment: {},
      }),
    );
    expect(resolved.service).toBe('fixture-app.campaigns');
    expect(coreCaptured(await readCaptured(output))).toEqual(EXPECTED_STRIPPED);
  });

  test('runGuardedLauncher strips BUN_INSPECT* while keeping launcher phase and refusal paths', async () => {
    const artifact = await tempRoot('inspector-launcher-guardian-');
    const runtimeRoot = await tempRoot('inspector-launcher-runtime-');
    const output = path.join(artifact, 'seen.json');
    const launcher = path.join(artifact, 'launcher.sh');
    await writeEnvDumpScript(launcher, output, { launcherVars: true });
    const id = randomUUID();
    const sha = 'a'.repeat(40);
    const guardianSource = 'export {};\n';
    await writeFile(path.join(artifact, 'release-sha'), sha);
    await writeFile(path.join(artifact, 'release-launcher-guardian.js'), guardianSource);
    await writeFile(
      path.join(artifact, RUNTIME_OUTPUTS),
      `release-launcher-guardian.js\t${createHash('sha256').update(guardianSource).digest('hex')}\trelease-launcher-guardian.js\n`,
    );
    await writeFile(
      path.join(artifact, 'release-launcher-context.json'),
      JSON.stringify({
        schema: 'release-launcher-context/v1',
        runtimeRoot,
        lockWaitSeconds: 1,
      }),
    );
    const launcherRoot = await acceptLauncher(artifact, id, sha);
    const exitCode = await withTemporaryEnvironment(INJECTED_INSPECTOR_ENV, () =>
      runGuardedLauncher(launcherRoot, id, sha, [launcher], {
        observationStateRoot: null,
      }),
    );
    expect(exitCode).toBe(0);
    const captured = await readCaptured(output);
    expect(coreCaptured(captured)).toEqual(EXPECTED_STRIPPED);
    expect(captured.phaseFile).toBe(path.join(launcherRoot, 'phase.json'));
    expect(captured.refusalFile).toBe(path.join(launcherRoot, 'refusal.json'));
  });

  test('wakeDevStand strips BUN_INSPECT* from declared install and build commands', async () => {
    const root = await tempRoot('inspector-park-wake-');
    const projectRoot = path.join(root, 'stand');
    const stateRoot = path.join(root, 'state');
    const profileFile = path.join(root, 'dev-stands.json');
    const installOutput = path.join(root, 'install-seen.json');
    const buildOutput = path.join(root, 'build-seen.json');
    const installScript = path.join(root, 'install.sh');
    const buildScript = path.join(root, 'build.sh');
    await mkdir(projectRoot, { recursive: true });
    await mkdir(stateRoot, { recursive: true });
    await writeFile(path.join(projectRoot, 'bun.lock'), '{}\n');
    await writeEnvDumpScript(installScript, installOutput);
    await writeEnvDumpScript(buildScript, buildOutput);
    await writeFile(
      profileFile,
      JSON.stringify({
        schema: 'node-dev-stands-policy/v1',
        autoPark: { enabled: false, defaultIdleAfterSeconds: 3600 },
        stands: [
          {
            id: 'demo-stand',
            projectId: 'demo-project',
            projectRoot,
            permanent: false,
            recoverablePaths: ['node_modules'],
            roles: [],
            wake: {
              lockfile: 'bun.lock',
              install: [installScript],
              build: [buildScript],
              requiredDiskBytes: 0,
              requiredMemoryBytes: 0,
              readinessUrls: [],
              externalUrls: [],
            },
          },
        ],
      }),
    );
    const outcome = await withTemporaryEnvironment(INJECTED_INSPECTOR_ENV, () =>
      wakeDevStand({
        standId: 'demo-stand',
        profileFile,
        stateRoot,
        measureHeadroom: async () => ({
          measuredAt: new Date().toISOString(),
          freeDiskBytes: 1024 * 1024 * 1024,
          availableMemoryBytes: 1024 * 1024 * 1024,
          totalMemoryBytes: 2 * 1024 * 1024 * 1024,
        }),
      }),
    );
    expect(outcome.state).toBe('hot');
    expect(coreCaptured(await readCaptured(installOutput))).toEqual(EXPECTED_STRIPPED);
    expect(coreCaptured(await readCaptured(buildOutput))).toEqual(EXPECTED_STRIPPED);
  });

  test('startPidfileRole strips BUN_INSPECT* both with and without role.env', async () => {
    const root = await tempRoot('inspector-pidfile-role-');
    for (const variant of [
      { name: 'with-env', env: { ROLE_EXTRA: 'from-role' }, expectedExtra: 'from-role' },
      { name: 'without-env', env: undefined, expectedExtra: null },
    ]) {
      const pidFile = path.join(root, `${variant.name}.pid`);
      const output = path.join(root, `${variant.name}-seen.json`);
      const starter = path.join(root, `${variant.name}-start.sh`);
      await writeEnvDumpScript(starter, output, {
        extraVar: 'ROLE_EXTRA',
        tail: `sleep 30 </dev/null >/dev/null 2>&1 &\necho "$!" > ${JSON.stringify(pidFile)}\nexit 0`,
      });
      const role: Extract<DevStandRoleDeclaration, { kind: 'pidfile' }> = {
        kind: 'pidfile',
        id: variant.name,
        pidFile,
        startArgv: [starter],
        ...(variant.env ? { env: variant.env } : {}),
        stopTimeoutMs: 2_000,
        startTimeoutMs: 5_000,
        forceKillOnTimeout: true,
      };
      try {
        await withTemporaryEnvironment(INJECTED_INSPECTOR_ENV, () =>
          startPidfileRole(role, root),
        );
        const captured = await readCaptured(output);
        expect(coreCaptured(captured)).toEqual(EXPECTED_STRIPPED);
        expect(captured.extra ?? null).toBe(variant.expectedExtra);
      } finally {
        await stopPidfileRole(role);
      }
    }
  });
});
