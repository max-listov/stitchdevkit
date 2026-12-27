import { describe, expect, test } from 'bun:test';
import { generateKeyPairSync, sign } from 'node:crypto';
import {
  chmod,
  mkdir,
  readdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { sha256Hex } from '../../src/canonical-json.ts';
import { runFiniteCommand } from '../../src/command.ts';
import { packageArchiveName } from '../../src/package-artifact.ts';
import { DEVKIT_PACKAGE_NAME } from '../../src/package-identity.ts';
import { hostAppsPlatformPaths } from '../src/host-apps/paths.ts';
import { HostAppsProfileSchema } from '../src/host-apps/profile.ts';
import { configureNodeUpdateSource } from '../src/node/update/configuration.ts';
import { verifyInstalledNodeSurfaceViaTarget } from '../src/node/update/delegated-verification.ts';
import { NODE_UPDATE_FAILURES_DIRECTORY } from '../src/node/update/failure-records.ts';
import { NodeUpdateRefusal } from '../src/node/update/refusal.ts';
import { updateNodeSurface } from '../src/node/update/surface-update.ts';
import { runNodeUpdate } from '../src/node/update/update.ts';
import { NODE_UPDATE_SELF_VERIFICATION_BUDGET_MS } from '../src/node/update/verification.ts';
import {
  bindUpdateNode,
  createUpdateNode,
  offerUpdateRelease,
  updateNodeLocation,
} from './fixtures/node-update-origin.ts';

const tempRoot = temporaryRoots();

const FUTURE_SCHEMA = 'host-apps-snapshot/v99';

interface TargetBinaryBehavior {
  version: string;
  binaryVersion?: string;
  installedVersion?: string | null;
  selfVerification?: 'verified' | 'failed' | 'not-installed';
  selfVerificationFailure?: string;
  planeVersion?: string;
  exitCode?: number;
  omitDevkitLink?: boolean;
  rawStatusOutput?: string;
}

/**
 * Installs a simulated newly upgraded generation whose `apps list --json` emits a newer
 * `host-apps-snapshot/v99` schema that the running updater's in-RAM `CandidateSnapshotSchema`
 * rejects, while its newly installed `devkit status --json` understands `v99` and answers the
 * delegated self-verification proof.
 */
async function installFutureSchemaGeneration(input: {
  paths: ReturnType<typeof hostAppsPlatformPaths>;
  traceFile: string;
  behavior: TargetBinaryBehavior;
}): Promise<void> {
  const { paths, traceFile, behavior } = input;
  const generationDir = path.join(paths.libraryRoot, behavior.version);
  await mkdir(generationDir, { recursive: true });
  await mkdir(paths.binRoot, { recursive: true });

  const futureSnapshot = {
    schema: FUTURE_SCHEMA,
    capturedAt: '2026-12-10T00:00:00.000Z',
    catalogRevision: 0,
    revisionSha256: 'a'.repeat(64),
    outcome: 'ok',
    rows: [],
    errors: [],
    nodePlane: {
      schema: 'node-plane/v1',
      nodeId: 'future-fixture',
      engineVersion: behavior.version,
      capabilities: [],
      residentRead: null,
    },
    engineFreshness: {
      schema: 'node-engine-freshness/v1',
      status: 'current',
      installedVersion: behavior.version,
      authorityVersion: behavior.version,
      authorityRevision: 1,
      authorityReleaseDigest: 'a'.repeat(64),
      checkedAt: '2026-12-10T00:00:00.000Z',
      detail: 'fixture',
    },
  };

  const binary = path.join(generationDir, 'stitchdevkit-node');
  const helper = path.join(generationDir, 'handler.ts');
  const statusPayload =
    behavior.rawStatusOutput ??
    JSON.stringify({
      schema: 'node-update-status/v1',
      binaryVersion: behavior.binaryVersion ?? behavior.version,
      installedVersion:
        behavior.installedVersion === undefined
          ? behavior.version
          : behavior.installedVersion,
      selfVerification: behavior.selfVerification ?? 'verified',
      ...(behavior.selfVerificationFailure
        ? { selfVerificationFailure: behavior.selfVerificationFailure }
        : {}),
      proof:
        (behavior.selfVerification ?? 'verified') === 'verified'
          ? {
              version: behavior.version,
              planeVersion: behavior.planeVersion ?? behavior.version,
              resident: 'not-declared',
              available: null,
              inventory: { outcome: 'ok', errors: 0 },
              futureAdditiveField: 'ignored-by-older-updater',
            }
          : null,
      futureStatusField: { schemaVersion: 99 },
    });
  const devkitExitCode =
    behavior.exitCode ?? ((behavior.selfVerification ?? 'verified') === 'failed' ? 1 : 0);

  await writeFile(
    helper,
    [
      'import { appendFileSync } from "node:fs";',
      'const invoked = Bun.argv[2] ?? "";',
      'const args = Bun.argv.slice(3);',
      `appendFileSync(${JSON.stringify(traceFile)}, JSON.stringify({ invoked, args, nodeRoot: Bun.env.DEVKIT_NODE_ROOT ?? null }) + "\\n");`,
      'if (invoked === "apps") {',
      `  if (args[0] === "--version") { console.log(${JSON.stringify(`apps ${behavior.version}`)}); process.exit(0); }`,
      '  if (args[0] === "exports") {',
      `    console.log(JSON.stringify({ schema: "node-export-inventory/v1", entries: [{ command: "devkit", effect: "mutate", path: ${JSON.stringify(path.join(paths.binRoot, 'devkit'))}, status: "installed", target: ${JSON.stringify(binary)} }], readCommands: [], mutatingCommands: ["devkit"] }));`,
      '    process.exit(0);',
      '  }',
      '  if (args[0] === "list") {',
      `    console.log(${JSON.stringify(JSON.stringify(futureSnapshot))});`,
      '    process.exit(0);',
      '  }',
      '  process.exit(2);',
      '}',
      'if (invoked === "devkit" && args[0] === "status" && args[1] === "--json") {',
      `  const snap = ${JSON.stringify(futureSnapshot)};`,
      `  if (snap.schema !== ${JSON.stringify(FUTURE_SCHEMA)}) process.exit(9);`,
      `  console.log(${JSON.stringify(statusPayload)});`,
      `  process.exit(${devkitExitCode});`,
      '}',
      'process.exit(2);',
      '',
    ].join('\n'),
  );
  await writeFile(
    binary,
    [
      '#!/bin/sh',
      `exec ${JSON.stringify(process.execPath)} ${JSON.stringify(helper)} "$(basename "$0")" "$@"`,
      '',
    ].join('\n'),
  );
  await chmod(binary, 0o755);

  const currentLink = path.join(paths.libraryRoot, 'current');
  await rm(currentLink, { force: true });
  await symlink(behavior.version, currentLink);

  await rm(paths.executable, { force: true });
  await symlink(binary, paths.executable);

  const devkitLink = path.join(paths.binRoot, 'devkit');
  await rm(devkitLink, { force: true });
  if (!behavior.omitDevkitLink) {
    await symlink(binary, devkitLink);
  }
}

function createSignedGithubReleaseFixture(version: string) {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const archiveName = packageArchiveName(DEVKIT_PACKAGE_NAME, version);
  const archiveBytes = new TextEncoder().encode(`archive-${version}`);
  const archiveSha256 = sha256Hex(archiveBytes);
  const sumsBytes = Buffer.from(`${archiveSha256}  ${archiveName}\n`, 'utf8');
  const sigBytes = sign(null, sumsBytes, privateKey);

  const server: ReturnType<typeof Bun.serve> = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request): Response {
      const url = new URL(request.url);
      const base = `http://127.0.0.1:${server.port}`;
      if (url.pathname === '/repos/example/devkit/releases/latest') {
        return Response.json({
          tag_name: `v${version}`,
          assets: [
            {
              name: 'SHA256SUMS',
              browser_download_url: `${base}/SHA256SUMS`,
              size: sumsBytes.byteLength,
            },
            {
              name: 'SHA256SUMS.sig',
              browser_download_url: `${base}/SHA256SUMS.sig`,
              size: sigBytes.byteLength,
            },
            {
              name: archiveName,
              browser_download_url: `${base}/${archiveName}`,
              size: archiveBytes.byteLength,
            },
          ],
        });
      }
      if (url.pathname === '/SHA256SUMS') return new Response(sumsBytes);
      if (url.pathname === '/SHA256SUMS.sig') return new Response(Buffer.from(sigBytes));
      if (url.pathname === `/${archiveName}`)
        return new Response(Buffer.from(archiveBytes));
      return new Response('not found', { status: 404 });
    },
  });

  return { server, publicKeyPem, apiBaseUrl: `http://127.0.0.1:${server.port}` };
}

async function setupGithubNode(input: {
  installedVersion: string;
  publicKeyPem: string;
  apiBaseUrl: string;
}) {
  const root = await tempRoot('node-update-cross-schema-gh-');
  const targetRoot = path.join(root, 'target');
  const homeDirectory = path.join(root, 'home');
  const paths = hostAppsPlatformPaths({ platform: 'linux', targetRoot, homeDirectory });
  await mkdir(path.dirname(paths.profileFile), { recursive: true });
  await mkdir(paths.stateRoot, { recursive: true });
  await mkdir(path.join(paths.libraryRoot, input.installedVersion), { recursive: true });
  await mkdir(homeDirectory, { recursive: true });
  await symlink(input.installedVersion, path.join(paths.libraryRoot, 'current'));
  const keyFile = path.join(root, 'release-public.pem');
  await writeFile(keyFile, input.publicKeyPem);
  await writeFile(
    paths.profileFile,
    JSON.stringify(
      HostAppsProfileSchema.parse({
        schema: 'host-apps-profile/v1',
        mode: 'systemd',
        nodeId: 'cross-schema-gh',
        environment: 'production',
        stateRoot: paths.stateRoot,
      }),
    ),
  );
  await configureNodeUpdateSource({
    platform: 'linux',
    targetRoot,
    homeDirectory,
    source: {
      kind: 'github-releases',
      repository: 'example/devkit',
      publicKeyFile: keyFile,
      apiBaseUrl: input.apiBaseUrl,
    },
  });
  return {
    root,
    targetRoot,
    homeDirectory,
    paths,
    traceFile: path.join(root, 'trace.jsonl'),
  };
}

const TraceEntrySchema = z.strictObject({
  invoked: z.string(),
  args: z.array(z.string()),
  nodeRoot: z.string().nullable(),
});

async function readTrace(traceFile: string) {
  const content = await readFile(traceFile, 'utf8').catch(
    // tolerates: missing trace file before any binary invocation occurs.
    () => '',
  );
  return content
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => TraceEntrySchema.parse(JSON.parse(line)));
}

describe('cross-schema post-install self-verification delegation', () => {
  test('github-releases devkit update delegates self-verification to the newly installed target devkit binary across a snapshot schema bump', async () => {
    const targetVersion = '9.9.9';
    const fixture = createSignedGithubReleaseFixture(targetVersion);
    try {
      const node = await setupGithubNode({
        installedVersion: '1.0.0',
        publicKeyPem: fixture.publicKeyPem,
        apiBaseUrl: fixture.apiBaseUrl,
      });

      const result = await runNodeUpdate({
        platform: 'linux',
        targetRoot: node.targetRoot,
        homeDirectory: node.homeDirectory,
        euid: 0,
        request: { mode: 'apply' },
        previousWriters: { processTable: async () => [] },
        apply: async (applyInput) => {
          await installFutureSchemaGeneration({
            paths: node.paths,
            traceFile: node.traceFile,
            behavior: { version: applyInput.version },
          });
          return { ok: true, detail: `installed ${applyInput.version}` };
        },
      });

      expect(result.status).toBe('updated');
      expect(result.selfVerification).toBe('verified');
      expect(result.observedVersion).toBe(targetVersion);
      expect(result.proof).toEqual({
        version: targetVersion,
        planeVersion: targetVersion,
        resident: 'not-declared',
        available: null,
        inventory: { outcome: 'ok', errors: 0 },
      });

      const trace = await readTrace(node.traceFile);
      expect(trace).toContainEqual({
        invoked: 'devkit',
        args: ['status', '--json'],
        nodeRoot: path.resolve(node.targetRoot),
      });
      expect(trace.some((entry) => entry.invoked === 'apps')).toBe(false);
    } finally {
      fixture.server.stop(true);
    }
  });

  test('signed-origin runNodeUpdate and direct updateNodeSurface share the same target-binary self-verification delegation across a snapshot schema bump', async () => {
    const targetVersion = '9.9.9';
    const machine = await createUpdateNode('1.0.0');
    await offerUpdateRelease({ ...machine, version: targetVersion });
    await bindUpdateNode(machine);
    const paths = hostAppsPlatformPaths(updateNodeLocation(machine));
    await writeFile(
      paths.profileFile,
      JSON.stringify(
        HostAppsProfileSchema.parse({
          schema: 'host-apps-profile/v1',
          mode: 'systemd',
          nodeId: 'cross-schema-origin',
          environment: 'production',
          stateRoot: paths.stateRoot,
          surfaceUpdateSource: { kind: 'local', root: machine.originRoot },
        }),
      ),
    );
    const traceFile = path.join(machine.root, 'trace-origin.jsonl');

    const result = await runNodeUpdate({
      ...updateNodeLocation(machine),
      euid: 0,
      request: { mode: 'apply' },
      previousWriters: { processTable: async () => [] },
      apply: async (applyInput) => {
        await installFutureSchemaGeneration({
          paths,
          traceFile,
          behavior: { version: applyInput.version },
        });
        return { ok: true, detail: `installed ${applyInput.version}` };
      },
    });

    expect(result.status).toBe('updated');
    expect(result.selfVerification).toBe('verified');
    expect(result.observedVersion).toBe(targetVersion);
    expect(result.proof?.version).toBe(targetVersion);
    const trace = await readTrace(traceFile);
    expect(trace).toContainEqual({
      invoked: 'devkit',
      args: ['status', '--json'],
      nodeRoot: path.resolve(machine.targetRoot),
    });

    /* Direct updateNodeSurface caller uses the exact same delegated post-install verifier. */
    const directMachine = await createUpdateNode('1.0.0');
    await offerUpdateRelease({ ...directMachine, version: targetVersion });
    await bindUpdateNode(directMachine);
    const directPaths = hostAppsPlatformPaths(updateNodeLocation(directMachine));
    const directTrace = path.join(directMachine.root, 'trace-direct.jsonl');
    const directResult = await updateNodeSurface({
      ...updateNodeLocation(directMachine),
      previousWriters: { processTable: async () => [] },
      apply: async (applyInput) => {
        await installFutureSchemaGeneration({
          paths: directPaths,
          traceFile: directTrace,
          behavior: { version: applyInput.version },
        });
        return { ok: true, detail: `installed ${applyInput.version}` };
      },
    });
    expect(directResult.status).toBe('updated');
    expect(directResult.installedVersion).toBe(targetVersion);
    expect(await readTrace(directTrace)).toContainEqual({
      invoked: 'devkit',
      args: ['status', '--json'],
      nodeRoot: path.resolve(directMachine.targetRoot),
    });
  });

  test('negative controls refuse failed delegated verification, stale binaryVersion, plane mismatch, missing devkit binary and bad output', async () => {
    const targetVersion = '9.9.9';
    const cases: Array<{
      label: string;
      behavior: TargetBinaryBehavior;
      expectedDetail: string;
      expectedLogSubstring?: string;
    }> = [
      {
        label: 'delegated selfVerification failed',
        behavior: {
          version: targetVersion,
          selfVerification: 'failed',
          selfVerificationFailure: 'node-update-resident-reader-unproved: socket closed',
        },
        expectedDetail: 'node-update-candidate-self-verification-failed',
        expectedLogSubstring: 'node-update-resident-reader-unproved: socket closed',
      },
      {
        label: 'stale binaryVersion from pre-upgrade devkit binary',
        behavior: {
          version: targetVersion,
          binaryVersion: '1.0.0',
        },
        expectedDetail: 'node-update-candidate-version-mismatch',
      },
      {
        label: 'mismatched proof planeVersion',
        behavior: {
          version: targetVersion,
          planeVersion: '1.0.0',
        },
        expectedDetail:
          'node-update-candidate-plane-mismatch: plane-1-0-0-freshness-9-9-9',
      },
      {
        label: 'missing installed devkit binary',
        behavior: {
          version: targetVersion,
          omitDevkitLink: true,
        },
        expectedDetail: 'node-update-candidate-export-mismatch: devkit-missing',
      },
      {
        label: 'non-zero exit with unparseable output',
        behavior: {
          version: targetVersion,
          rawStatusOutput: 'not-json',
          exitCode: 2,
        },
        expectedDetail: 'node-update-candidate-self-verification-failed: exit-2',
      },
    ];

    const fixture = createSignedGithubReleaseFixture(targetVersion);
    try {
      for (const scenario of cases) {
        const node = await setupGithubNode({
          installedVersion: '1.0.0',
          publicKeyPem: fixture.publicKeyPem,
          apiBaseUrl: fixture.apiBaseUrl,
        });
        const result = await runNodeUpdate({
          platform: 'linux',
          targetRoot: node.targetRoot,
          homeDirectory: node.homeDirectory,
          euid: 0,
          request: { mode: 'apply' },
          previousWriters: { processTable: async () => [] },
          apply: async () => {
            await installFutureSchemaGeneration({
              paths: node.paths,
              traceFile: node.traceFile,
              behavior: scenario.behavior,
            });
            return { ok: true, detail: `installed ${targetVersion}` };
          },
        });
        expect(result.status, scenario.label).toBe('failed');
        expect(result.selfVerification, scenario.label).toBe('failed');
        expect(result.detail, scenario.label).toBe(scenario.expectedDetail);
        if (scenario.expectedLogSubstring) {
          const failureDir = path.join(
            node.paths.stateRoot,
            NODE_UPDATE_FAILURES_DIRECTORY,
          );
          const logs = await readdir(failureDir);
          expect(logs.length, scenario.label).toBeGreaterThan(0);
          const logText = await readFile(path.join(failureDir, logs[0] ?? ''), 'utf8');
          expect(logText, scenario.label).toContain(scenario.expectedLogSubstring);
        }
      }
    } finally {
      fixture.server.stop(true);
    }
  });

  test('delegated verification names a timeout when the newly installed devkit binary stalls', async () => {
    const targetRoot = await tempRoot('node-update-delegated-timeout-');
    const paths = hostAppsPlatformPaths({ platform: 'linux', targetRoot });
    await mkdir(paths.binRoot, { recursive: true });
    const stalling = path.join(paths.binRoot, 'devkit');
    await writeFile(stalling, '#!/bin/sh\nexec sleep 60\n');
    await chmod(stalling, 0o755);

    const declaredTimeouts: number[] = [];
    const refusal = await verifyInstalledNodeSurfaceViaTarget({
      paths,
      targetRoot,
      version: '9.9.9',
      run: (command) => {
        declaredTimeouts.push(command.timeoutMs ?? Number.NaN);
        return runFiniteCommand({ ...command, timeoutMs: 200 });
      },
    }).then(
      () => null,
      (error: unknown) => error,
    );

    expect(declaredTimeouts).toEqual([NODE_UPDATE_SELF_VERIFICATION_BUDGET_MS]);
    expect(refusal).toBeInstanceOf(NodeUpdateRefusal);
    if (!(refusal instanceof NodeUpdateRefusal)) throw new Error('expected refusal');
    expect(refusal.externalDetail()).toBe(
      'node-update-candidate-self-verification-failed: self-verification-timeout',
    );
  });
});
