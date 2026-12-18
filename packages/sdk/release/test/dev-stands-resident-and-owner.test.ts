import { describe, expect, test } from 'bun:test';
import { chmod, mkdir, writeFile } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import path from 'node:path';
import { LOCAL_API_VERSION } from '@stitchwire/client/contracts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { until } from '../../../../test/fixtures/until.ts';
import { defineDevStand } from '../src/dev-stand/contract.ts';
import { renderDevStandPlan } from '../src/dev-stand/render.ts';
import { runNodeMulticall } from '../src/node/commands/multicall-cli.ts';
import { runNodeDevStandCli } from '../src/node/dev-stands/cli.ts';
import { parkDevStand } from '../src/node/dev-stands/park-wake.ts';
import {
  createNodeReadOnlyClient,
  nodeReadRequest,
} from '../src/node/read/read-only-client.ts';
import { createLocalResidentNodeReadDelivery } from '../src/node/read/read-only-local.ts';
import { callResidentNodeRead } from '../src/node/resident/node-read-client.ts';
import { startResidentNodeReadService } from '../src/node/resident/node-read-service.ts';
import { RuntimeOwnerServiceSchema } from '../src/runtime/owner/owner-declaration.ts';
import {
  RUNTIME_OWNER_INGRESS_PATH,
  RUNTIME_OWNER_REVISION,
  RUNTIME_OWNER_SERVICE,
} from '../src/runtime/owner/owner-policy.ts';
import { createRuntimeOwnerWireClient } from '../src/runtime/wire/owner-wire-client.ts';
import { NO_PROCESSES } from './fixtures/no-processes.ts';

const tempRoot = temporaryRoots();

async function postRuntimeIngress(
  socketPath: string,
  input: { caller: string; operation: string; payload: unknown },
): Promise<{ status: number; body: unknown }> {
  const raw = JSON.stringify({
    v: 1,
    id: crypto.randomUUID(),
    caller: input.caller,
    service: RUNTIME_OWNER_SERVICE,
    revision: RUNTIME_OWNER_REVISION,
    operation: input.operation,
    payload: JSON.stringify(input.payload),
  });
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        socketPath,
        path: RUNTIME_OWNER_INGRESS_PATH,
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(raw),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.once('error', reject);
        res.once('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          resolve({
            status: res.statusCode ?? 0,
            body: text ? JSON.parse(text) : null,
          });
        });
      },
    );
    req.once('error', reject);
    req.end(raw);
  });
}

describe('dev stands resident read API and runtime-owner pin/unpin command', () => {
  test('production startResidentNodeReadService wires discovered devkit-dev units, dev-stand-parking.json, live roles and the pin/unpin grants of a remote caller', async () => {
    const root = await tempRoot('dev-stands-resident-');
    const etcDir = path.join(root, 'etc');
    const stateRoot = path.join(root, 'state');
    const unitDir = path.join(root, 'systemd-units');
    const projectRoot = path.join(root, 'demo-stand');
    await mkdir(etcDir, { recursive: true });
    await mkdir(stateRoot, { recursive: true });
    await mkdir(unitDir, { recursive: true });
    await mkdir(path.join(projectRoot, 'src'), { recursive: true });
    await mkdir(path.join(projectRoot, 'node_modules/pkg'), { recursive: true });
    await writeFile(path.join(projectRoot, 'src/index.ts'), 'export const v = 1;\n');
    await writeFile(
      path.join(projectRoot, '.passport.json'),
      `${JSON.stringify({
        identity: {
          repositoryId: 'example-org/example-service',
          project: 'example-service',
        },
      })}\n`,
    );
    await writeFile(
      path.join(projectRoot, 'node_modules/pkg/file.bin'),
      'x'.repeat(4096),
    );

    const renderedPlan = renderDevStandPlan({
      declaration: defineDevStand({
        id: 'demo-stand.v2_dev',
        recoverablePaths: ['node_modules'],
        roles: [
          {
            id: 'web',
            command: { executable: 'bun', args: ['src/index.ts'] },
            memoryPause: { mode: 'pausable', reason: 'resident test' },
          },
        ],
      }),
      repoRoot: projectRoot,
      user: 'devuser',
      group: 'devgroup',
      resolvedExecutables: { web: process.execPath },
    });
    const renderedUnit = renderedPlan.units[0];
    if (!renderedUnit) throw new Error('expected rendered unit');
    await writeFile(path.join(unitDir, renderedUnit.unit), renderedUnit.contents);

    const fakeSystemctl = path.join(root, 'fake-systemctl');
    await writeFile(
      fakeSystemctl,
      [
        '#!/usr/bin/env bun',
        'const [cmd, unit] = Bun.argv.slice(2);',
        `if (cmd === 'show' && unit === ${JSON.stringify(renderedUnit.unit)}) {`,
        '  console.log("LoadState=loaded\\nActiveState=active\\nMainPID=4242\\nTasksCurrent=1");',
        '  process.exit(0);',
        '}',
        'process.exit(1);',
      ].join('\n'),
    );
    await chmod(fakeSystemctl, 0o755);

    const profileFile = path.join(etcDir, 'apps-profile.json');
    const parkingFile = path.join(etcDir, 'dev-stand-parking.json');
    await writeFile(
      profileFile,
      `${JSON.stringify({
        schema: 'host-apps-profile/v1',
        mode: 'systemd',
        nodeId: 'resident-dev-node',
        environment: 'development',
        stateRoot,
        runtimeOwnerService: {
          nodeConfigFile: '/etc/stitchwire/node.json',
          callers: [
            {
              caller: 'observer-agent',
              scopes: ['runtime-read', 'dev-stand-pin'],
              targets: ['demo-stand.v2_dev'],
            },
            {
              caller: 'control-only',
              scopes: ['runtime-control'],
              targets: ['demo-stand.v2_dev'],
            },
            {
              caller: 'reader-only',
              scopes: ['runtime-read'],
              targets: ['demo-stand.v2_dev'],
            },
            {
              caller: 'other-agent',
              scopes: ['dev-stand-pin'],
              targets: ['other-stand'],
            },
          ],
        },
      })}\n`,
    );
    await writeFile(
      parkingFile,
      `${JSON.stringify({
        schema: 'dev-stand-parking/v1',
        autoPark: { enabled: true, defaultIdleAfterSeconds: 3_600 },
      })}\n`,
    );

    // No manually injected runtimeOwner: exercises real node-read-service -> createInstalledRuntimeOwner wiring.
    const service = await startResidentNodeReadService({
      profileFile,
      socketPath: path.join(root, 'node-read.sock'),
      httpSocketPath: path.join(root, 'node-http.sock'),
      runtimeOwnerSocketPath: path.join(root, 'runtime-owner.sock'),
      devStandSystemdUnitDir: unitDir,
      devStandRoleOptions: { systemctlCommand: fakeSystemctl },
    });

    try {
      const readClient = createNodeReadOnlyClient({
        delivery: createLocalResidentNodeReadDelivery({
          socketPath: service.socketPath,
        }),
      });
      const compatible = await readClient.call(
        nodeReadRequest({ operation: 'node-dev-stands-read' }),
      );
      expect(compatible.status).toBe('supported');
      if (compatible.status !== 'supported' || compatible.response.status !== 'ok') {
        throw new Error('expected supported ok resident response');
      }
      expect(compatible.response.operation).toBe('node-dev-stands-read');

      await until(async () => {
        const snap = await callResidentNodeRead(
          nodeReadRequest({ operation: 'node-dev-stands-read' }),
          { socketPath: service.socketPath },
        );
        return (
          snap.status === 'ok' &&
          snap.operation === 'node-dev-stands-read' &&
          snap.result.stands[0]?.roles[0]?.status === 'running'
        );
      });

      const strictResp = await callResidentNodeRead(
        nodeReadRequest({ operation: 'node-dev-stands-read' }),
        { socketPath: service.socketPath },
      );
      if (strictResp.status !== 'ok' || strictResp.operation !== 'node-dev-stands-read') {
        throw new Error('expected node-dev-stands-read response');
      }
      expect(strictResp.result.policyConfigured).toBe(true);
      expect(strictResp.result.stands).toHaveLength(1);
      expect(strictResp.result.stands[0]).toMatchObject({
        id: 'demo-stand.v2_dev',
        projectId: 'example-service',
        state: 'hot',
        permanent: false,
        pin: null,
        reclaimableBytes: 4096,
      });
      expect(strictResp.result.stands[0]?.roles).toEqual([
        {
          id: 'web',
          kind: 'systemd',
          status: 'running',
          pid: 4242,
          unit: renderedUnit.unit,
          processName: null,
        },
      ]);

      // Read-only dev-stand-pin grant probe: works with dev-stand-pin alone (no runtime-read) and refuses callers without it.
      const narrowPinCaps = await postRuntimeIngress(service.runtimeOwnerSocketPath, {
        caller: 'other-agent',
        operation: 'capabilities',
        payload: { requestId: crypto.randomUUID() },
      });
      expect(narrowPinCaps.status).toBe(403);
      const narrowPinGrants = await postRuntimeIngress(service.runtimeOwnerSocketPath, {
        caller: 'other-agent',
        operation: 'dev-stand-pin-grants',
        payload: { requestId: crypto.randomUUID() },
      });
      expect(narrowPinGrants.status).toBe(200);
      expect(narrowPinGrants.body).toEqual({
        schema: 'dev-stand-pin-grants/v1',
        targets: ['other-stand'],
      });
      for (const nonPinCaller of ['reader-only', 'control-only', 'stranger']) {
        const deniedGrants = await postRuntimeIngress(service.runtimeOwnerSocketPath, {
          caller: nonPinCaller,
          operation: 'dev-stand-pin-grants',
          payload: { requestId: crypto.randomUUID() },
        });
        expect(deniedGrants.status).toBe(403);
      }

      // An authorized remote caller pins via production runtime-owner ingress with narrow dev-stand-pin scope.
      const pinUntil = new Date(Date.now() + 7_200_000).toISOString();
      const pinReply = await postRuntimeIngress(service.runtimeOwnerSocketPath, {
        caller: 'observer-agent',
        operation: 'dev-stand-pin',
        payload: {
          requestId: crypto.randomUUID(),
          standId: 'demo-stand.v2_dev',
          until: pinUntil,
          reason: 'active user preview session',
        },
      });
      expect(pinReply.status).toBe(200);
      expect(pinReply.body).toMatchObject({
        status: 'pinned',
        standId: 'demo-stand.v2_dev',
        pin: {
          until: pinUntil,
          reason: 'active user preview session',
          setBy: 'observer-agent',
        },
      });

      // Narrow scope negative control: dev-stand-pin NEVER grants start, restart-execute, cancel or external-close.
      const startDenied = await postRuntimeIngress(service.runtimeOwnerSocketPath, {
        caller: 'observer-agent',
        operation: 'start',
        payload: {
          requestId: crypto.randomUUID(),
          definitionId: 'demo-stand',
          expectedDefinitionRevision: 1,
          expectedPlanDigest: 'a'.repeat(64),
        },
      });
      expect(startDenied.status).toBe(403);
      const restartDenied = await postRuntimeIngress(service.runtimeOwnerSocketPath, {
        caller: 'observer-agent',
        operation: 'restart-execute',
        payload: {
          requestId: crypto.randomUUID(),
          definitionId: 'demo-stand',
          expectedCatalogRevision: 1,
          expectedDefinitionRevision: 1,
          expectedPreviewDigest: 'a'.repeat(64),
        },
      });
      expect(restartDenied.status).toBe(403);
      const cancelDenied = await postRuntimeIngress(service.runtimeOwnerSocketPath, {
        caller: 'observer-agent',
        operation: 'cancel',
        payload: {
          requestId: crypto.randomUUID(),
          operationId: crypto.randomUUID(),
        },
      });
      expect(cancelDenied.status).toBe(403);

      const pinnedRead = await callResidentNodeRead(
        nodeReadRequest({ operation: 'node-dev-stands-read' }),
        { socketPath: service.socketPath },
      );
      if (pinnedRead.status !== 'ok' || pinnedRead.operation !== 'node-dev-stands-read') {
        throw new Error('expected pinned read');
      }
      expect(pinnedRead.result.stands[0]?.state).toBe('pinned');
      expect(pinnedRead.result.stands[0]?.pin?.setBy).toBe('observer-agent');
      await expect(
        parkDevStand({
          procRoot: NO_PROCESSES,
          standId: 'demo-stand.v2_dev',
          profileFile,
          systemdUnitDir: unitDir,
        }),
      ).rejects.toMatchObject({ code: 'stand-pinned' });

      // Unauthorized callers (runtime-control only, wrong scope, wrong target, unknown caller) get 403.
      for (const badCaller of [
        'control-only',
        'reader-only',
        'other-agent',
        'stranger',
      ]) {
        const denied = await postRuntimeIngress(service.runtimeOwnerSocketPath, {
          caller: badCaller,
          operation: 'dev-stand-pin',
          payload: {
            requestId: crypto.randomUUID(),
            standId: 'demo-stand.v2_dev',
            until: pinUntil,
            reason: 'unauthorized attempt',
          },
        });
        expect(denied.status).toBe(403);
      }

      // Invalid inputs: empty reason refused by schema (400), past `until` returns status: 'invalid'.
      const emptyReason = await postRuntimeIngress(service.runtimeOwnerSocketPath, {
        caller: 'observer-agent',
        operation: 'dev-stand-pin',
        payload: {
          requestId: crypto.randomUUID(),
          standId: 'demo-stand.v2_dev',
          until: pinUntil,
          reason: '   ',
        },
      });
      expect(emptyReason.status).toBe(400);

      const pastUntil = await postRuntimeIngress(service.runtimeOwnerSocketPath, {
        caller: 'observer-agent',
        operation: 'dev-stand-pin',
        payload: {
          requestId: crypto.randomUUID(),
          standId: 'demo-stand.v2_dev',
          until: new Date(Date.now() - 60_000).toISOString(),
          reason: 'expired window',
        },
      });
      expect(pastUntil.status).toBe(200);
      expect(pastUntil.body).toMatchObject({
        status: 'invalid',
        standId: 'demo-stand.v2_dev',
      });

      // Wire client `unpinDevStand` round-trip over the same ingress.
      const wireClient = createRuntimeOwnerWireClient({
        target: 'resident-dev-node',
        client: {
          invokeService: async (call) => {
            const reply = await postRuntimeIngress(service.runtimeOwnerSocketPath, {
              caller: 'observer-agent',
              operation: call.operation,
              payload: JSON.parse(call.payload),
            });
            return {
              v: LOCAL_API_VERSION,
              traceId: call.traceId ?? crypto.randomUUID(),
              outcome: {
                status: 'response',
                delivery: 'received',
                httpStatus: reply.status,
                payload: JSON.stringify(reply.body),
              },
            };
          },
          stream: () => {
            throw new Error('stream unused in test');
          },
        },
      });
      expect(await wireClient.devStandPinGrants()).toEqual({
        schema: 'dev-stand-pin-grants/v1',
        targets: ['demo-stand.v2_dev'],
      });
      expect(await wireClient.unpinDevStand('demo-stand.v2_dev')).toEqual({
        status: 'unpinned',
        standId: 'demo-stand.v2_dev',
      });

      const afterUnpin = await callResidentNodeRead(
        nodeReadRequest({ operation: 'node-dev-stands-read' }),
        { socketPath: service.socketPath },
      );
      if (afterUnpin.status !== 'ok' || afterUnpin.operation !== 'node-dev-stands-read') {
        throw new Error('expected unpinned read');
      }
      expect(afterUnpin.result.stands[0]?.pin).toBeNull();
      expect(afterUnpin.result.stands[0]?.state).toBe('hot');

      // CLI checks: status, extend, and subcommand --help.
      const lines: string[] = [];
      expect(
        await runNodeDevStandCli(['status', '--json', '--profile', profileFile], {
          write: (line) => lines.push(line),
          systemdUnitDir: unitDir,
        }),
      ).toBe(0);
      expect(JSON.parse(lines.at(-1) ?? '{}').stands[0]?.id).toBe('demo-stand.v2_dev');
      expect(
        await runNodeDevStandCli(
          [
            'extend',
            'demo-stand.v2_dev',
            '--seconds',
            '900',
            '--json',
            '--profile',
            profileFile,
          ],
          { write: (line) => lines.push(line), systemdUnitDir: unitDir },
        ),
      ).toBe(0);
      const helpLines: string[] = [];
      expect(
        await runNodeMulticall({
          command: 'node-dev-stand',
          args: ['park', '--help'],
          write: (line) => helpLines.push(line),
        }),
      ).toBe(0);
      expect(helpLines.join('')).toContain('usage: node-dev-stand');
    } finally {
      await service.close();
    }
  });

  test('resident socket returns policyConfigured: false when no dev stands or host defaults exist', async () => {
    const root = await tempRoot('dev-stands-absent-');
    const etcDir = path.join(root, 'etc');
    const stateRoot = path.join(root, 'state');
    const emptyUnitDir = path.join(root, 'empty-units');
    await mkdir(etcDir, { recursive: true });
    await mkdir(stateRoot, { recursive: true });
    await mkdir(emptyUnitDir, { recursive: true });
    const profileFile = path.join(etcDir, 'apps-profile.json');
    await writeFile(
      profileFile,
      `${JSON.stringify({
        schema: 'host-apps-profile/v1',
        mode: 'systemd',
        nodeId: 'unconfigured-dev-node',
        environment: 'development',
        stateRoot,
      })}\n`,
    );
    const service = await startResidentNodeReadService({
      profileFile,
      socketPath: path.join(root, 'node-read.sock'),
      httpSocketPath: path.join(root, 'node-http.sock'),
      runtimeOwnerSocketPath: path.join(root, 'runtime-owner.sock'),
      devStandSystemdUnitDir: emptyUnitDir,
    });
    try {
      const reply = await callResidentNodeRead(
        nodeReadRequest({ operation: 'node-dev-stands-read' }),
        { socketPath: service.socketPath },
      );
      expect(reply.status).toBe('ok');
      if (reply.status !== 'ok' || reply.operation !== 'node-dev-stands-read') {
        throw new Error('expected node-dev-stands-read response');
      }
      expect(reply.result.policyConfigured).toBe(false);
      expect(reply.result.autoParkEnabled).toBe(false);
      expect(reply.result.stands).toEqual([]);
    } finally {
      await service.close();
    }
  });

  test('pure-reader contract boundary excludes release engine, build runtime and node:fs', async () => {
    const repoRoot = path.resolve(import.meta.dir, '../../../..');
    const build = await Bun.build({
      entrypoints: [
        path.join(repoRoot, 'packages/sdk/release/src/node/read/read-only-contract.ts'),
      ],
      target: 'bun',
      metafile: true,
      external: ['zod'],
    });
    expect(build.success).toBe(true);
    const inputs = Object.keys(build.metafile?.inputs ?? {});
    expect(inputs.some((file) => file.includes('release/src/engine/'))).toBe(false);
    expect(inputs.some((file) => file.endsWith('packages/sdk/src/index.ts'))).toBe(false);
    expect(inputs.some((file) => file.includes('dev-stands/recoverable-paths.ts'))).toBe(
      false,
    );
    expect(
      inputs.some(
        (file) =>
          file.includes('release/src/build/') && !file.endsWith('build/build-mode.ts'),
      ),
    ).toBe(false);

    const allImports = Object.values(build.metafile?.inputs ?? {}).flatMap((entry) =>
      entry.imports.map((item) => item.path),
    );
    expect(
      allImports.some(
        (specifier) => specifier === 'node:fs' || specifier.startsWith('node:fs/'),
      ),
    ).toBe(false);

    const contractBuild = await Bun.build({
      entrypoints: [
        path.join(repoRoot, 'packages/sdk/release/src/node/dev-stands/contract.ts'),
      ],
      target: 'bun',
      metafile: true,
      external: ['zod'],
    });
    expect(contractBuild.success).toBe(true);
    const contractInputs = Object.keys(contractBuild.metafile?.inputs ?? {});
    expect(contractInputs.some((file) => file.includes('release/src/engine/'))).toBe(
      false,
    );
    expect(contractInputs.some((file) => file.includes('release/src/build/'))).toBe(
      false,
    );

    // Target format alignment: RuntimeOwnerServiceSchema accepts DevStandIdSchema ids (dots, underscores, up to 128 chars).
    const parsed = RuntimeOwnerServiceSchema.safeParse({
      nodeConfigFile: '/etc/stitchwire/node.json',
      callers: [
        {
          caller: 'observer-agent',
          scopes: ['dev-stand-pin'],
          targets: ['my_app.v2-stand', 'a'.repeat(128)],
        },
      ],
    });
    expect(parsed.success).toBe(true);
    expect(
      RuntimeOwnerServiceSchema.safeParse({
        nodeConfigFile: '/etc/stitchwire/node.json',
        callers: [
          {
            caller: 'observer-agent',
            scopes: ['dev-stand-pin'],
            targets: ['../escape'],
          },
        ],
      }).success,
    ).toBe(false);
  });
});
