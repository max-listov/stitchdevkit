import { describe, expect, test } from 'bun:test';
import {
  chmod,
  copyFile,
  mkdir,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { requireProcess } from '../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import { ConsumerCheckFailure } from '../src/accountability/consumer-check-failure.ts';
import { inspectConsumerGateProof, inspectSelf } from '../src/accountability/inspect.ts';
import { verifySelf } from '../src/accountability/verify.ts';
import { RELEASE_STATE_ROOT_ENV } from '../src/application-state-root.ts';
import { canonicalDigest } from '../src/canonical-json.ts';
import { consumerCheckFailureExit } from '../src/consumer-verify-cli.ts';
import { doctorConsumer } from '../src/doctor.ts';
import type { GateAttestation } from '../src/gate-attestation.ts';
import { publishGateAttestation, readGateAttestation } from '../src/gate-attestation.ts';
import { inspectGateFreshness } from '../src/gate-freshness.ts';
import { openRunProgress } from '../src/run-progress.ts';
import {
  formatRunProgressEnvironment,
  RUN_PROGRESS_ENVIRONMENT,
} from '../src/run-progress-contract.ts';
import { readRunProgressFiles } from '../src/run-progress-files.ts';
import { accountabilityConsumer } from './fixtures/accountability-consumer.ts';

/** The arguments a reader takes for a fixture: where it is and the key its release verifies by. */
function keyed(value: { root: string; publicKeyPem: string }) {
  return { root: value.root, publicKeyPem: value.publicKeyPem };
}

function countingCheck(counterFile: string): string {
  return `echo x >> ${counterFile}`;
}

async function gateRunCount(counterFile: string): Promise<number> {
  const raw = await Bun.file(counterFile)
    .text()
    .catch(() => '');
  return raw.split('\n').filter(Boolean).length;
}

const tempRoot = temporaryRoots();

describe('self accountability', () => {
  test('a schema 1 attestation is refused with the reason, whatever its digest says', async () => {
    const workspace = await tempRoot('devkit-v1-attestation-');
    const file = path.join(workspace, 'gates.json');
    const content: Omit<GateAttestation, 'attestationDigest'> = {
      schemaVersion: 3,
      gateDigest: 'a'.repeat(64),
      commands: ['bun run check'],
      toolIdentity: { runtime: 'bun', version: '1.3.14', runtimeProbe: null },
      startedAt: '2026-08-09T13:27:25.805Z',
      finishedAt: '2026-08-09T13:28:06.763Z',
      results: [{ command: 'bun run check', exitCode: 0 }],
      quality: { witnessed: false },
    };
    const v1 = { ...content, schemaVersion: 1 };
    await writeFile(
      file,
      `${JSON.stringify({ ...v1, attestationDigest: canonicalDigest(v1) }, null, 2)}\n`,
    );
    await expect(readGateAttestation(file)).rejects.toThrow('gate-attestation-retired');
    /* A tampered one is still refused for its digest first: retirement is not a way around integrity. */
    await writeFile(
      file,
      `${JSON.stringify({ ...v1, commands: ['bun run x'], attestationDigest: canonicalDigest(v1) }, null, 2)}\n`,
    );
    await expect(readGateAttestation(file)).rejects.toThrow(
      'Gate attestation digest mismatch',
    );
    /* The control: the current schema is read and published as before. */
    const published = await publishGateAttestation(file, content);
    expect(published.schemaVersion).toBe(3);
    expect((await readGateAttestation(file))?.schemaVersion).toBe(3);
    expect((await readGateAttestation(file))?.toolIdentity.runtimeProbe).toBeNull();
  });

  test('a schema 2 attestation is not an attestation: it says nothing of Quality, and the gate runs again', async () => {
    const workspace = await tempRoot('devkit-counter-v2-');
    const counter = path.join(workspace, 'gate-runs');
    const value = await accountabilityConsumer([countingCheck(counter)]);
    await verifySelf(keyed(value));
    const current = JSON.parse(await readFile(value.attestationPath, 'utf8'));
    const { attestationDigest: _digest, quality: _quality, ...rest } = current;
    const v2 = { ...rest, schemaVersion: 2 };
    await writeFile(
      value.attestationPath,
      `${JSON.stringify({ ...v2, attestationDigest: canonicalDigest(v2) }, null, 2)}\n`,
    );
    /* Neither read as a witness nor completed with a guess, and tamper evidence still comes first. */
    expect(await readGateAttestation(value.attestationPath)).toBeNull();
    expect((await inspectConsumerGateProof(keyed(value))).status).toBe('unverified');
    expect((await doctorConsumer(keyed(value))).checks).toContainEqual(
      expect.objectContaining({
        id: 'quality-gate',
        status: 'failed',
        detail: expect.stringContaining('run the gate again'),
      }),
    );
    await writeFile(
      value.attestationPath,
      `${JSON.stringify({ ...v2, commands: ['bun run x'], attestationDigest: canonicalDigest(v2) }, null, 2)}\n`,
    );
    await expect(readGateAttestation(value.attestationPath)).rejects.toThrow(
      'Gate attestation digest mismatch',
    );
    await writeFile(
      value.attestationPath,
      `${JSON.stringify({ ...v2, attestationDigest: canonicalDigest(v2) }, null, 2)}\n`,
    );
    const rerun = await verifySelf(keyed(value));
    expect(rerun).toMatchObject({
      gates: 'executed',
      reason: 'no attestation recorded yet',
    });
    expect(await gateRunCount(counter)).toBe(2);
    expect((await readGateAttestation(value.attestationPath))?.schemaVersion).toBe(3);
  });

  test('reports the installed dependency as unverified before the first verify', async () => {
    const value = await accountabilityConsumer();
    const inspection = await inspectSelf(keyed(value));
    expect(inspection.dependencies).toHaveLength(1);
    for (const dependency of inspection.dependencies) {
      expect(dependency.state).toBe('unverified');
      expect(dependency.version).toBe('1.2.3');
    }
  });

  test('one gate run records itself on this machine and inspection turns verified, with the receipt untouched', async () => {
    const workspace = await tempRoot('devkit-self-counter-');
    const counter = path.join(workspace, 'gate-runs');
    const value = await accountabilityConsumer([countingCheck(counter)]);
    const receiptBefore = await readFile(value.receiptPath, 'utf8');
    const result = await verifySelf(keyed(value));
    expect(result.gates).toBe('executed');
    expect(result.dependencies).toEqual(['stitchdevkit']);
    expect(await gateRunCount(counter)).toBe(1);

    /* A run proves nothing about the dependency, so it writes nothing into the tree it commits. */
    expect(await readFile(value.receiptPath, 'utf8')).toBe(receiptBefore);
    const inspection = await inspectSelf(keyed(value));
    for (const dependency of inspection.dependencies) {
      expect(dependency.state).toBe('verified');
      expect(dependency.details).toEqual([]);
    }
  });

  /*
   * A gate's tests kept a spool beside the sources, and a release refused it as state it could not
   * ship. The gate commands now get a state root of the run's own, removed when the run ends.
   */
  test('the gate commands keep their state under a root of the run, outside the tree, gone after it', async () => {
    const workspace = await tempRoot('devkit-self-state-');
    const seen = path.join(workspace, 'state-root');
    const value = await accountabilityConsumer([
      `printf %s "$DEVKIT_RELEASE_STATE_ROOT" > ${seen} && mkdir -p "$DEVKIT_RELEASE_STATE_ROOT/logs" && echo spool > "$DEVKIT_RELEASE_STATE_ROOT/logs/audit"`,
    ]);
    expect((await verifySelf({ ...keyed(value), environment: {} })).gates).toBe(
      'executed',
    );
    const stateRoot = await readFile(seen, 'utf8');
    expect(path.isAbsolute(stateRoot)).toBe(true);
    expect(path.relative(value.root, stateRoot).startsWith('..')).toBe(true);
    expect(await stat(stateRoot).catch(() => null)).toBeNull();
  });

  test('verifySelf strips inherited Bun inspector variables from gate commands while keeping caller env', async () => {
    const workspace = await tempRoot('devkit-self-inspector-');
    const seen = path.join(workspace, 'seen.json');
    const probe = path.join(workspace, 'probe.ts');
    await writeFile(
      probe,
      `await Bun.write(${JSON.stringify(seen)}, JSON.stringify({
  inspect: Bun.env.BUN_INSPECT ?? null,
  connectTo: Bun.env.BUN_INSPECT_CONNECT_TO ?? null,
  notify: Bun.env.BUN_INSPECT_NOTIFY ?? null,
  preload: Bun.env.BUN_INSPECT_PRELOAD ?? null,
  kept: Bun.env.KEEP_ME ?? null,
}));\n`,
    );
    const value = await accountabilityConsumer([`bun ${probe}`]);
    const verified = await verifySelf({
      ...keyed(value),
      environment: {
        KEEP_ME: 'kept',
        BUN_INSPECT: '1',
        BUN_INSPECT_CONNECT_TO: 'unix:///tmp/stale.sock',
        BUN_INSPECT_NOTIFY: 'unix:///tmp/notify.sock',
        BUN_INSPECT_PRELOAD: '/tmp/preload.ts',
      },
    });
    expect(verified.gates).toBe('executed');
    expect(JSON.parse(await readFile(seen, 'utf8'))).toEqual({
      inspect: null,
      connectTo: null,
      notify: null,
      preload: null,
      kept: 'kept',
    });
  });

  test('a consumer the DevKit engine does not release is not held to release declarations', async () => {
    const workspace = await tempRoot('devkit-self-no-engine-');
    const value = await accountabilityConsumer([
      countingCheck(path.join(workspace, 'gate-runs')),
    ]);
    await verifySelf(keyed(value));
    const result = await doctorConsumer(keyed(value));
    expect(result.checks).toContainEqual(
      expect.objectContaining({ id: 'release-engine', status: 'passed' }),
    );
    for (const id of [
      'release-observation',
      'runtime-manifest',
      'host-apps-registration',
    ])
      expect(result.checks.some((entry) => entry.id === id)).toBeFalse();
  });

  test('a second verify reuses the attestation without re-running the gate', async () => {
    const workspace = await tempRoot('devkit-self-counter-');
    const counter = path.join(workspace, 'gate-runs');
    const value = await accountabilityConsumer([countingCheck(counter)]);
    await verifySelf(keyed(value));
    const receiptBefore = await readFile(value.receiptPath, 'utf8');
    const second = await verifySelf(keyed(value));
    expect(second.gates).toBe('reused');
    expect(await readFile(value.receiptPath, 'utf8')).toBe(receiptBefore);
    expect(await gateRunCount(counter)).toBe(1);
  });

  /*
   * The defect this pins: binding a receipt to HEAD meant a commit invalidated
   * the receipt it contained, so every product change needed a second,
   * machine-authored commit whose only content was that binding.
   */
  /*
   * Freshness was judged by clocks against the last commit: an edit and its revert, or a neighbour's
   * edit in the same hour, read as fresh or stale wrongly. The attestation names the commit and tree
   * the gate started on; whether it proves a commit is `candidateGateProof`'s answer.
   */
  test('the attestation names its commit and tree, and a changed tree is stale', async () => {
    const value = await accountabilityConsumer();
    const head = await requireProcess(['git', 'rev-parse', 'HEAD'], value.root);
    const tree = await requireProcess(['git', 'rev-parse', 'HEAD^{tree}'], value.root);
    await verifySelf(keyed(value));
    const attestation = await readGateAttestation(value.attestationPath);
    expect(attestation?.source).toEqual({ commit: head, tree, dirty: false });
    expect((await inspectConsumerGateProof(keyed(value))).status).toBe('verified');
    await writeFile(path.join(value.root, 'feature.ts'), 'export {};\n');
    expect((await inspectConsumerGateProof(keyed(value))).status).toBe('stale');
    /* A file the declaration excludes does not change what the gate attested. */
    await rm(path.join(value.root, 'feature.ts'));
    await mkdir(path.join(value.root, 'docs'), { recursive: true });
    await writeFile(path.join(value.root, 'docs/notes.md'), 'notes\n');
    expect((await inspectConsumerGateProof(keyed(value))).status).toBe('verified');
  });

  test('a run leaves nothing it wrote newer than its attestation', async () => {
    const value = await accountabilityConsumer();
    const result = await verifySelf(keyed(value));
    expect(result).toMatchObject({ gates: 'executed' });
    const attestation = await readGateAttestation(value.attestationPath);
    const finishedAt = Date.parse(attestation?.finishedAt ?? '');
    const receiptWritten = (await stat(value.receiptPath)).mtimeMs;
    expect(receiptWritten).toBeLessThanOrEqual(finishedAt + 1);
    expect((await inspectConsumerGateProof(keyed(value))).status).toBe('verified');
    /* A file the gate reads, written after the run, is still a change. */
    await writeFile(path.join(value.root, 'feature.ts'), 'export {};\n');
    expect((await inspectConsumerGateProof(keyed(value))).status).toBe('stale');
  });

  test('a verify after the commit that carried it rewrites nothing', async () => {
    const value = await accountabilityConsumer();
    await writeFile(path.join(value.root, 'feature.ts'), 'export {};\n');
    await verifySelf(keyed(value));
    await requireProcess(['git', 'add', '.'], value.root);
    await requireProcess(['git', 'commit', '-m', 'feature'], value.root);
    const receiptAfterCommit = await readFile(value.receiptPath, 'utf8');

    const second = await verifySelf(keyed(value));

    expect(second.gates).toBe('reused');
    expect(await readFile(value.receiptPath, 'utf8')).toBe(receiptAfterCommit);
    expect(await requireProcess(['git', 'status', '--porcelain'], value.root)).toBe('');
  });

  /*
   * The second machine is the real test. Its gate run is a different run, with
   * different timestamps, so anything run-shaped in the receipt made two
   * developers rewrite a tracked file at each other forever.
   */
  test('a second machine verifying the same bytes rewrites nothing', async () => {
    const value = await accountabilityConsumer();
    await writeFile(path.join(value.root, 'feature.ts'), 'export {};\n');
    await verifySelf(keyed(value));
    await requireProcess(['git', 'add', '.'], value.root);
    await requireProcess(['git', 'commit', '-m', 'feature'], value.root);
    const authored = await readFile(value.receiptPath, 'utf8');

    /* Another machine: same bytes, no attestation of its own, and no archive until it restores one. */
    const elsewhere = await tempRoot('devkit-self-clone-');
    const clone = path.join(elsewhere, 'consumer');
    await requireProcess(['git', 'clone', value.root, clone], elsewhere);
    await rm(path.join(clone, '.devkit/gates.json'), { force: true });
    await expect(
      verifySelf({ root: clone, publicKeyPem: value.publicKeyPem }),
    ).rejects.toThrow('devkit restore');
    await mkdir(path.join(clone, '.devkit/archives'), { recursive: true });
    await copyFile(
      path.join(value.root, '.devkit/archives/stitchdevkit-1.2.3.tgz'),
      path.join(clone, '.devkit/archives/stitchdevkit-1.2.3.tgz'),
    );

    const result = await verifySelf({ root: clone, publicKeyPem: value.publicKeyPem });

    expect(result.gates).toBe('executed');
    expect(await readFile(path.join(clone, '.devkit/dependencies.json'), 'utf8')).toBe(
      authored,
    );
    expect(await requireProcess(['git', 'status', '--porcelain'], clone)).not.toContain(
      'dependencies.json',
    );
  });

  test('a managed declaration is read as the release project, and one that does not load is not a release', async () => {
    const value = await accountabilityConsumer();
    await mkdir(path.join(value.root, 'scripts/release'), { recursive: true });
    const declaration = path.join(value.root, 'scripts/release/declaration.ts');
    await writeFile(
      declaration,
      `export const managedApplicationRelease = { project: ${JSON.stringify({
        id: 'doctor-managed-fixture',
        observation: { enabled: true },
        runtimeManifest: {},
        hostApps: { enabled: false },
      })} };\n`,
    );
    const judged = async () =>
      (await doctorConsumer(keyed(value))).checks.filter((entry) =>
        [
          'release-engine',
          'release-observation',
          'runtime-manifest',
          'host-apps-registration',
        ].includes(entry.id),
      );
    expect(await judged()).toEqual([
      expect.objectContaining({ id: 'release-observation', status: 'passed' }),
      expect.objectContaining({ id: 'runtime-manifest', status: 'passed' }),
      expect.objectContaining({
        id: 'host-apps-registration',
        status: 'failed',
        detail:
          'host apps registration declaration is missing from scripts/release/declaration.ts',
      }),
    ]);

    await writeFile(declaration, 'export const managedApplicationRelease = ;\n');
    for (const check of await judged()) {
      expect(check.status).toBe('failed');
      expect(check.detail).toContain(
        'cannot be checked: scripts/release/declaration.ts does not load as a release project',
      );
    }
    expect((await judged()).map((check) => check.id)).not.toContain('release-engine');
  });

  test('devkit-doctor accepts LibraryReleaseDeclaration modules in scripts/releases/declaration.ts while keeping broken modules fail-closed', async () => {
    const value = await accountabilityConsumer();
    await rm(path.join(value.root, 'scripts/release/project-config.ts'), {
      force: true,
    });
    const declaration = path.join(value.root, 'scripts/releases/declaration.ts');
    await mkdir(path.dirname(declaration), { recursive: true });

    const judged = async () => {
      const report = await doctorConsumer(keyed(value));
      return {
        report,
        operational: report.checks.filter((entry) =>
          [
            'release-engine',
            'release-observation',
            'runtime-manifest',
            'host-apps-registration',
          ].includes(entry.id),
        ),
      };
    };

    /* Positive control 1: exported factory function importing LibraryReleaseDeclaration from stitchdevkit/release/library. */
    await writeFile(
      declaration,
      [
        "import type { LibraryReleaseDeclaration } from 'stitchdevkit/release/library';",
        'export function createExampleLibraryDeclaration(): LibraryReleaseDeclaration {',
        '  return {',
        "    journal: { projectId: 'example-lib', registry: 'npm', packageName: 'example-lib' },",
        "    forge: { repository: 'owner/example-lib' },",
        "    stageEntry: 'scripts/releases/stage.ts',",
        "    tags: [{ prefix: 'v', packages: [{ name: 'example-lib' }], latest: true }],",
        '    tagMessage: (tag) => tag.version,',
        '    proofs: [],',
        '  } as unknown as LibraryReleaseDeclaration;',
        '}',
        '',
      ].join('\n'),
    );
    const factoryVerdict = await judged();
    expect(factoryVerdict.operational).toEqual([
      expect.objectContaining({
        id: 'release-engine',
        status: 'passed',
        detail: expect.stringContaining(
          'scripts/releases/declaration.ts declares a library release',
        ),
      }),
    ]);

    /* Positive control 2: direct exported LibraryReleaseDeclaration object (no direct subpath import required). */
    await writeFile(
      declaration,
      [
        'export const EXAMPLE_LIBRARY = {',
        "  journal: { projectId: 'example-lib', registry: 'npm', packageName: 'example-lib' },",
        "  forge: { repository: 'owner/example-lib' },",
        "  stageEntry: 'scripts/releases/stage.ts',",
        "  tags: [{ prefix: 'v', packages: [{ name: 'example-lib' }], latest: true }],",
        "  proofs: [{ kind: 'workflow-run', workflow: 'ci.yml', start: 'ci', settle: 'evidence' }],",
        '};',
        '',
      ].join('\n'),
    );
    const objectVerdict = await judged();
    expect(objectVerdict.operational).toEqual([
      expect.objectContaining({
        id: 'release-engine',
        status: 'passed',
      }),
    ]);

    /* Negative control 1: syntax error still fails closed even with stitchdevkit/release/library import. */
    await writeFile(
      declaration,
      "import type { LibraryReleaseDeclaration } from 'stitchdevkit/release/library';\nexport function create( {;\n",
    );
    const syntaxVerdict = await judged();
    expect(syntaxVerdict.operational.map((check) => check.id)).toEqual([
      'release-observation',
      'runtime-manifest',
      'host-apps-registration',
    ]);
    for (const check of syntaxVerdict.operational) {
      expect(check.status).toBe('failed');
      expect(check.detail).toContain(
        'cannot be checked: scripts/releases/declaration.ts does not load as a release project',
      );
    }

    /* Negative control 2: top-level throw at import time fails closed. */
    await writeFile(
      declaration,
      "import type { LibraryReleaseDeclaration } from 'stitchdevkit/release/library';\nthrow new Error('broken declaration');\nexport function create() { return null; }\n",
    );
    const throwVerdict = await judged();
    for (const check of throwVerdict.operational) {
      expect(check.status).toBe('failed');
    }

    /* Negative control 3: invalid app releaseProject export fails closed even if library contract is imported. */
    await writeFile(
      declaration,
      "import type { LibraryReleaseDeclaration } from 'stitchdevkit/release/library';\nexport const releaseProject = { invalid: true };\nexport function create() { return null; }\n",
    );
    const invalidAppVerdict = await judged();
    expect(invalidAppVerdict.operational.map((check) => check.id)).toEqual([
      'release-observation',
      'runtime-manifest',
      'host-apps-registration',
    ]);
    for (const check of invalidAppVerdict.operational) {
      expect(check.status).toBe('failed');
    }

    /* Negative control 4: commented-out library import or unrelated export fails closed. */
    await writeFile(
      declaration,
      "// import type { LibraryReleaseDeclaration } from 'stitchdevkit/release/library';\nexport function helper() { return {}; }\n",
    );
    const commentVerdict = await judged();
    expect(commentVerdict.operational.map((check) => check.id)).toEqual([
      'release-observation',
      'runtime-manifest',
      'host-apps-registration',
    ]);
    for (const check of commentVerdict.operational) {
      expect(check.status).toBe('failed');
    }
  });

  test('devkit-doctor recognizes scripts/releases/, stitchdevkit.releaseModule, and checks single-version CalVer for applications', async () => {
    /* 1. scripts/releases/project-config.ts is recognized, fails when observation is disabled, and passes when clean CalVer. */
    const plural = await accountabilityConsumer();
    await mkdir(path.join(plural.root, 'scripts/releases'), { recursive: true });
    await mkdir(path.join(plural.root, 'packages/backend'), { recursive: true });
    const rootManifestPath = path.join(plural.root, 'package.json');
    const rootManifest = JSON.parse(await readFile(rootManifestPath, 'utf8'));
    await writeFile(
      rootManifestPath,
      JSON.stringify({
        ...rootManifest,
        version: '2026.12.06.1',
        workspaces: ['packages/*'],
      }),
    );
    await writeFile(
      path.join(plural.root, 'packages/backend/package.json'),
      JSON.stringify({ name: '@example/backend', private: true, version: '0.1.0' }),
    );
    const pluralConfig = path.join(plural.root, 'scripts/releases/project-config.ts');
    await writeFile(
      pluralConfig,
      `export const releaseProject = ${JSON.stringify({
        id: 'plural-app',
        observation: { enabled: false },
        runtimeManifest: {},
        hostApps: { enabled: true },
        productRelease: {
          unit: {
            id: 'plural-app',
            kind: 'application',
            versionStrategy: { kind: 'calendar', timeZone: 'UTC' },
          },
        },
      })};\n`,
    );
    const first = await doctorConsumer(keyed(plural));
    expect(first.checks.map((c) => c.id)).not.toContain('release-engine');
    expect(first.checks).toContainEqual(
      expect.objectContaining({
        id: 'release-observation',
        status: 'failed',
      }),
    );
    expect(first.checks).toContainEqual(
      expect.objectContaining({
        id: 'application-versioning',
        status: 'failed',
        detail: expect.stringContaining('packages/backend/package.json'),
      }),
    );

    /* Removing duplicate version from private sub-package and enabling observation turns checks green. */
    await writeFile(
      path.join(plural.root, 'packages/backend/package.json'),
      JSON.stringify({ name: '@example/backend', private: true }),
    );
    await writeFile(
      pluralConfig,
      `export const releaseProject = ${JSON.stringify({
        id: 'plural-app',
        observation: { enabled: true },
        runtimeManifest: {},
        hostApps: { enabled: true },
        productRelease: {
          unit: {
            id: 'plural-app',
            kind: 'application',
            versionStrategy: { kind: 'calendar', timeZone: 'UTC' },
          },
        },
      })};\n`,
    );
    const clean = await doctorConsumer(keyed(plural));
    expect(clean.checks).toContainEqual(
      expect.objectContaining({ id: 'release-observation', status: 'passed' }),
    );
    expect(clean.checks).toContainEqual(
      expect.objectContaining({ id: 'application-versioning', status: 'passed' }),
    );

    /* SemVer application without versionStrategy: calendar emits an advisory warning. */
    await writeFile(
      pluralConfig,
      `export const releaseProject = ${JSON.stringify({
        id: 'plural-app',
        observation: { enabled: true },
        runtimeManifest: {},
        hostApps: { enabled: true },
        productRelease: {
          unit: { id: 'plural-app', kind: 'application' },
        },
      })};\n`,
    );
    const semverWarn = await doctorConsumer(keyed(plural));
    expect(semverWarn.checks).toContainEqual(
      expect.objectContaining({
        id: 'application-versioning',
        status: 'warning',
        blocking: false,
      }),
    );

    /* 2. Explicit package.json stitchdevkit.releaseModule works (nested and root-level), and invalid/missing/symlink-escaping values fail closed without convention fallback. */
    const custom = await accountabilityConsumer();
    await mkdir(path.join(custom.root, 'deploy/config'), { recursive: true });
    await writeFile(
      path.join(custom.root, 'deploy/config/release.ts'),
      `export const releaseProject = ${JSON.stringify({
        id: 'custom-entry-app',
        observation: { enabled: true },
        runtimeManifest: {},
        hostApps: { enabled: true },
      })};\n`,
    );
    const customManifestPath = path.join(custom.root, 'package.json');
    const customManifest = JSON.parse(await readFile(customManifestPath, 'utf8'));
    await writeFile(
      customManifestPath,
      JSON.stringify({
        ...customManifest,
        stitchdevkit: { releaseModule: 'deploy/config/release.ts' },
      }),
    );
    const customOk = await doctorConsumer(keyed(custom));
    expect(customOk.checks).toContainEqual(
      expect.objectContaining({ id: 'release-observation', status: 'passed' }),
    );

    /* Root-level releaseModule ("release.ts") must NOT collide with root package.json or scan the whole repo. */
    await writeFile(
      path.join(custom.root, 'release.ts'),
      `export const releaseProject = ${JSON.stringify({
        id: 'root-entry-app',
        observation: { enabled: true },
        runtimeManifest: {},
        hostApps: { enabled: true },
      })};\n`,
    );
    await writeFile(
      customManifestPath,
      JSON.stringify({
        ...customManifest,
        scripts: { ...customManifest.scripts, 'release:check': 'devkit-release check' },
        stitchdevkit: { releaseModule: 'release.ts' },
      }),
    );
    const rootLevelOk = await doctorConsumer(keyed(custom));
    expect(rootLevelOk.checks).toContainEqual(
      expect.objectContaining({ id: 'release-observation', status: 'passed' }),
    );
    expect(
      rootLevelOk.checks.find((check) => check.id === 'layout-release-engine-partial'),
    ).toBeUndefined();

    /* Invalid releaseModule fails closed even when a conventional scripts/release/project-config.ts exists. */
    await mkdir(path.join(custom.root, 'scripts/release'), { recursive: true });
    await writeFile(
      path.join(custom.root, 'scripts/release/project-config.ts'),
      `export const releaseProject = ${JSON.stringify({
        id: 'fallback-should-not-win',
        observation: { enabled: true },
        runtimeManifest: {},
        hostApps: { enabled: true },
      })};\n`,
    );
    await writeFile(
      customManifestPath,
      JSON.stringify({
        ...customManifest,
        stitchdevkit: { releaseModule: '../outside.ts' },
      }),
    );
    const customBad = await doctorConsumer(keyed(custom));
    expect(customBad.checks).toContainEqual(
      expect.objectContaining({
        id: 'release-engine',
        status: 'failed',
        blocking: true,
      }),
    );

    /* Symlink inside repo resolving outside repo root is refused fail-closed via realpath. */
    const outsideTarget = path.join(custom.workspaceRoot, 'escaped-release.ts');
    await writeFile(outsideTarget, 'export const releaseProject = {};\n');
    await symlink(outsideTarget, path.join(custom.root, 'deploy/escape.ts'));
    await writeFile(
      customManifestPath,
      JSON.stringify({
        ...customManifest,
        stitchdevkit: { releaseModule: 'deploy/escape.ts' },
      }),
    );
    const symlinkBad = await doctorConsumer(keyed(custom));
    expect(symlinkBad.checks).toContainEqual(
      expect.objectContaining({
        id: 'release-engine',
        status: 'failed',
        blocking: true,
      }),
    );
  });

  test('refuses a tracked attestation and names the file', async () => {
    const value = await accountabilityConsumer();
    const activeSha = 'e'.repeat(40);
    const runtimeRoot = path.join(value.workspaceRoot, 'runtime');
    const nodeRoot = path.join(value.workspaceRoot, 'node');
    await mkdir(path.join(value.root, 'scripts/release'), { recursive: true });
    await writeFile(
      path.join(value.root, 'scripts/release/project-config.ts'),
      `export const releaseProject = ${JSON.stringify({
        id: 'doctor-fixture',
        observation: { enabled: true },
        runtimeManifest: {},
        hostApps: { enabled: true },
        runtimeRoot,
      })};\n`,
    );
    await mkdir(path.join(runtimeRoot, 'releases', activeSha), { recursive: true });
    await mkdir(path.join(runtimeRoot, 'state/runtime/receipts'), { recursive: true });
    await symlink(
      path.join(runtimeRoot, 'releases', activeSha),
      path.join(runtimeRoot, 'current'),
    );
    await writeFile(
      path.join(runtimeRoot, 'state/runtime/receipts', `${activeSha}.json`),
      '{}\n',
    );
    const catalogRoot = path.join(nodeRoot, 'var/lib/stitchdevkit/apps');
    await mkdir(catalogRoot, { recursive: true });
    await writeFile(
      path.join(catalogRoot, 'catalog.json'),
      `${JSON.stringify({ deployments: [{ identity: { projectId: 'doctor-fixture' } }] })}\n`,
    );
    await verifySelf(keyed(value));
    await requireProcess(['git', 'add', '.devkit/gates.json'], value.root);
    await requireProcess(['git', 'commit', '-m', 'track the attestation'], value.root);

    const result = await doctorConsumer({ ...keyed(value), nodeRoot });

    expect(
      result.checks.filter((entry) => entry.id.startsWith('release-')),
    ).toContainEqual(
      expect.objectContaining({ id: 'release-observation', status: 'passed' }),
    );
    expect(result.checks).toContainEqual(
      expect.objectContaining({ id: 'terminal-release-receipt', status: 'passed' }),
    );
    expect(result.checks).toContainEqual(
      expect.objectContaining({ id: 'host-apps-catalog-row', status: 'passed' }),
    );

    const check = result.checks.find((entry) => entry.id === 'attestation-untracked');
    expect(check?.status).toBe('failed');
    expect(check?.blocking).toBe(true);
    expect(check?.detail).toContain('.devkit/gates.json');
    expect(check?.detail).toContain('git rm --cached');
    /* The refusal is what to do next, not the verify script that cannot fix it. */
    const firstRefusal = result.checks.find(
      (entry) => entry.blocking && entry.status === 'failed',
    );
    expect(firstRefusal).toBeDefined();
    expect(result.nextCommand).toBe(firstRefusal?.detail ?? null);

    /* Half-applied remediation is not remediation: HEAD still ships the file. */
    await requireProcess(['git', 'rm', '--cached', '.devkit/gates.json'], value.root);
    const staged = await doctorConsumer(keyed(value));
    const stagedCheck = staged.checks.find(
      (entry) => entry.id === 'attestation-untracked',
    );
    expect(stagedCheck?.status).toBe('failed');
    expect(stagedCheck?.detail).toContain('already removed from the index');
    expect(stagedCheck?.detail).toContain('HEAD');
    expect(stagedCheck?.detail).not.toContain('git rm --cached');

    await requireProcess(['git', 'commit', '-m', 'untrack the attestation'], value.root);
    const untracked = await doctorConsumer(keyed(value));
    expect(
      untracked.checks.find((entry) => entry.id === 'attestation-untracked')?.status,
    ).toBe('passed');
  });

  test('publishes a read-only exact gate proof for release reuse', async () => {
    const value = await accountabilityConsumer();
    const before = await inspectConsumerGateProof(keyed(value));
    expect(before.status).toBe('unverified');
    expect(before.attestationDigest).toBeNull();

    await verifySelf(keyed(value));
    const proof = await inspectConsumerGateProof(keyed(value));
    expect(proof.status).toBe('verified');
    expect(proof.gateDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(proof.attestationDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(proof.commands).toEqual(['bun -e "console.log(\'verified\')"']);
    expect(proof.toolIdentity.runtime).toBe('bun');
  });

  test('runtime probe output participates in reusable tool identity', async () => {
    const workspace = await tempRoot('devkit-runtime-probe-');
    const probe = path.join(workspace, 'runtime-version');
    await writeFile(probe, 'one\n');
    const value = await accountabilityConsumer();
    const declaration = JSON.parse(await readFile(value.declarationPath, 'utf8'));
    declaration.runtimeProbe = `cat ${probe}`;
    await writeFile(value.declarationPath, `${JSON.stringify(declaration)}\n`);
    await verifySelf(keyed(value));
    await writeFile(probe, 'two\n');
    const result = await verifySelf(keyed(value));
    expect(result.reason).toBe('runtime identity changed');
  });

  test('reentrant verification fails before acquiring the gate lock', async () => {
    const value = await accountabilityConsumer();
    await expect(
      verifySelf({
        ...keyed(value),
        environment: { ...Bun.env, DEVKIT_VERIFY_ACTIVE: value.attestationPath },
      }),
    ).rejects.toThrow('remove verifySelf from gate.commands');
    expect(await Bun.file(`${value.attestationPath}.lock`).exists()).toBeFalse();
  });

  test('a docs-only change does not run the gate again', async () => {
    const workspace = await tempRoot('devkit-self-counter-');
    const counter = path.join(workspace, 'gate-runs');
    const value = await accountabilityConsumer([countingCheck(counter)]);
    await verifySelf(keyed(value));
    const before = await readFile(value.receiptPath, 'utf8');
    await mkdir(path.join(value.root, 'docs'), { recursive: true });
    await writeFile(path.join(value.root, 'docs/task.md'), '# closed\n');
    const result = await verifySelf(keyed(value));
    expect(result.gates).toBe('reused');
    expect(await gateRunCount(counter)).toBe(1);
    expect(await readFile(value.receiptPath, 'utf8')).toBe(before);
  });

  test('changing analysed source re-runs the gate', async () => {
    const workspace = await tempRoot('devkit-self-counter-');
    const counter = path.join(workspace, 'gate-runs');
    const value = await accountabilityConsumer([countingCheck(counter)]);
    await verifySelf(keyed(value));
    await writeFile(path.join(value.root, 'source.ts'), 'export {};\n');
    const result = await verifySelf(keyed(value));
    expect(result.gates).toBe('executed');
    expect(result.reason).toBe('gate-impacting source changed');
    expect(await gateRunCount(counter)).toBe(2);
  });

  test('editing the gate declaration re-runs the gate', async () => {
    const workspace = await tempRoot('devkit-self-counter-');
    const counter = path.join(workspace, 'gate-runs');
    const value = await accountabilityConsumer([countingCheck(counter)]);
    await verifySelf(keyed(value));
    const declaration = JSON.parse(await readFile(value.declarationPath, 'utf8'));
    declaration.impact = { excludedPaths: ['docs/**', 'extra/**'] };
    await writeFile(value.declarationPath, `${JSON.stringify(declaration)}\n`);
    const result = await verifySelf(keyed(value));
    expect(result.gates).toBe('executed');
    expect(await gateRunCount(counter)).toBe(2);
  });

  test('a tampered artifact makes the dependency invalid', async () => {
    const value = await accountabilityConsumer();
    await verifySelf(keyed(value));
    await writeFile(
      path.join(value.root, '.devkit/archives/stitchdevkit-1.2.3.tgz'),
      'tampered',
    );
    const inspection = await inspectSelf(keyed(value));
    const release = inspection.dependencies.find(
      (entry) => entry.name === 'stitchdevkit',
    );
    expect(release?.state).toBe('invalid');
    expect(release?.details.join('\n')).toContain('signs');
  });

  test('a tampered attestation is rejected, not trusted', async () => {
    const value = await accountabilityConsumer();
    await verifySelf(keyed(value));
    const attestation = JSON.parse(await readFile(value.attestationPath, 'utf8'));
    attestation.commands = ['something else'];
    await writeFile(value.attestationPath, `${JSON.stringify(attestation, null, 2)}\n`);
    await expect(verifySelf(keyed(value))).rejects.toThrow(
      'Gate attestation digest mismatch',
    );
  });

  test('a failed check leaves no reusable evidence', async () => {
    const value = await accountabilityConsumer(['exit 3']);
    await expect(verifySelf(keyed(value))).rejects.toThrow('Consumer check failed');
    expect(await Bun.file(value.attestationPath).exists()).toBeFalse();
  });

  /*
   * A red step is the gate's verdict. `devkit verify` once ended it as an uncaught error, so the
   * operator read the source lines of the bundle that threw it and its stack under the step's
   * own output, as if the verifier had crashed.
   */
  test('a failed check ends the command as one error line and its next step, exit 1', async () => {
    const value = await accountabilityConsumer(['exit 3']);
    const failure = await verifySelf(keyed(value)).then(
      () => null,
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(ConsumerCheckFailure);
    const lines: string[] = [];
    expect(consumerCheckFailureExit(failure, (line) => lines.push(line))).toBe(1);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toStartWith('error: Consumer check failed: ');
    expect(lines[1]).toStartWith('Next: fix what the ');
    expect(lines.join('\n')).not.toContain('    at ');
    const defect = new TypeError('broken verifier');
    expect(() => consumerCheckFailureExit(defect, () => undefined)).toThrow(defect);
  });

  test('a drifting run preserves previous evidence and legacy post-run-only evidence is not reusable', async () => {
    const workspace = await tempRoot('devkit-source-drift-');
    const trigger = path.join(workspace, 'trigger');
    const value = await accountabilityConsumer([
      `if test -f ${trigger}; then echo rewritten > source.ts; fi`,
    ]);
    await writeFile(path.join(value.root, 'source.ts'), 'before');
    await verifySelf(keyed(value));
    const original = await readFile(value.attestationPath, 'utf8');
    await writeFile(trigger, 'rewrite');
    await writeFile(path.join(value.root, 'source.ts'), 'concurrent');
    await expect(verifySelf(keyed(value))).rejects.toThrow(
      'gate-source-changed-during-run',
    );
    expect(await readFile(value.attestationPath, 'utf8')).toBe(original);
    await rm(trigger);
    await verifySelf(keyed(value));
    const current = await readGateAttestation(value.attestationPath);
    if (!current) throw new Error('expected attestation');
    const { inputDigest: _input, attestationDigest: _digest, ...legacy } = current;
    await publishGateAttestation(value.attestationPath, legacy);
    expect((await inspectConsumerGateProof(keyed(value))).status).toBe('stale');
    expect((await verifySelf(keyed(value))).gates).toBe('executed');
    expect((await verifySelf(keyed(value))).gates).toBe('reused');
  });

  test('concurrent verifiers serialise onto one gate execution', async () => {
    const workspace = await tempRoot('devkit-self-counter-');
    const counter = path.join(workspace, 'gate-runs');
    const value = await accountabilityConsumer([countingCheck(counter)]);
    const outcomes = await Promise.all([
      verifySelf(keyed(value)),
      verifySelf(keyed(value)),
    ]);
    expect(await gateRunCount(counter)).toBe(1);
    expect(outcomes.filter((outcome) => outcome.gates === 'executed')).toHaveLength(1);
  });

  test('a consumer without a gate declaration fails with an explanation', async () => {
    const value = await accountabilityConsumer();
    await rm(value.declarationPath);
    await expect(verifySelf(keyed(value))).rejects.toThrow();
  });

  test('verifySelf writes the freshness receipt only from a gate it executed, never from a reused attestation', async () => {
    const stateHome = await tempRoot('devkit-verify-freshness-');
    const environment = { XDG_STATE_HOME: stateHome };
    const value = await accountabilityConsumer();

    const first = await verifySelf({ ...keyed(value), environment });
    expect(first.gates).toBe('executed');

    const freshAfterRun = await inspectGateFreshness({
      root: value.root,
      environment,
    });
    expect(freshAfterRun.status).toBe('fresh');
    if (freshAfterRun.status !== 'fresh') return;
    expect(freshAfterRun.mode).toBe('full');
    expect(freshAfterRun.receiptPath.startsWith(stateHome)).toBe(true);

    const gitStatus = await requireProcess(['git', 'status', '--porcelain'], value.root);
    expect(gitStatus).not.toContain('gate-freshness');

    /* A source addition marks the receipt stale. */
    const extraFile = path.join(value.root, 'extra.ts');
    await writeFile(extraFile, 'export const added = 1;\n');
    const staleAfterAdd = await inspectGateFreshness({
      root: value.root,
      environment,
    });
    expect(staleAfterAdd.status).toBe('stale');
    if (staleAfterAdd.status === 'stale') {
      expect(staleAfterAdd.added).toContain('extra.ts');
    }

    /* A reused attestation does not stand in for a gate: a deleted receipt stays missing. */
    await rm(extraFile);
    await rm(freshAfterRun.receiptPath);
    const reusedWithoutReceipt = await verifySelf({ ...keyed(value), environment });
    expect(reusedWithoutReceipt.gates).toBe('reused');
    expect((await inspectGateFreshness({ root: value.root, environment })).status).toBe(
      'missing',
    );

    /* A gate that runs again writes it from the tree it proved. */
    await writeFile(extraFile, 'export const added = 2;\n');
    expect((await verifySelf({ ...keyed(value), environment })).gates).toBe('executed');
    const freshAgain = await inspectGateFreshness({ root: value.root, environment });
    expect(freshAgain.status).toBe('fresh');

    /*
     * The attestation digest does not count the executable bit and the receipt does: after a chmod
     * the attestation is reused, no gate saw the new mode, and the receipt stays as the gate wrote it.
     */
    const receiptBytes = await readFile(freshAgain.receiptPath);
    const manifestPath = path.join(value.root, 'package.json');
    await chmod(manifestPath, 0o755);
    const reusedAfterChmod = await verifySelf({ ...keyed(value), environment });
    expect(reusedAfterChmod.gates).toBe('reused');
    const staleAfterChmod = await inspectGateFreshness({
      root: value.root,
      environment,
    });
    expect(staleAfterChmod.status).toBe('stale');
    if (staleAfterChmod.status === 'stale') {
      expect(staleAfterChmod.modified).toEqual(['package.json']);
    }
    expect(await readFile(freshAgain.receiptPath)).toEqual(receiptBytes);
  });

  test('verifySelf inside a release keeps no freshness receipt', async () => {
    const stateHome = await tempRoot('devkit-verify-freshness-release-');
    const releaseState = await tempRoot('devkit-verify-release-state-');
    const environment = {
      XDG_STATE_HOME: stateHome,
      [RELEASE_STATE_ROOT_ENV]: releaseState,
    };
    const value = await accountabilityConsumer();
    expect((await verifySelf({ ...keyed(value), environment })).gates).toBe('executed');
    expect(
      (
        await inspectGateFreshness({
          root: value.root,
          environment: { XDG_STATE_HOME: stateHome },
        })
      ).status,
    ).toBe('missing');
  });
});

describe('isolated tooling package', () => {
  /*
   * A project may keep its release tooling in scripts/release with its own
   * package.json; the receipt's packageFiles points there and the file: spec is
   * relative to that directory. The self loader must honour it.
   */
  test('verifies a dependency declared in a sub-package manifest', async () => {
    const value = await accountabilityConsumer();
    const tooling = path.join(value.root, 'scripts/release');
    await mkdir(tooling, { recursive: true });
    await writeFile(
      path.join(tooling, 'package.json'),
      `${JSON.stringify({
        name: 'tooling',
        devDependencies: {
          stitchdevkit: 'file:../../.devkit/archives/stitchdevkit-1.2.3.tgz',
        },
      })}\n`,
    );
    const rootPackage = JSON.parse(
      await readFile(path.join(value.root, 'package.json'), 'utf8'),
    );
    delete rootPackage.devDependencies.stitchdevkit;
    await writeFile(
      path.join(value.root, 'package.json'),
      `${JSON.stringify(rootPackage)}\n`,
    );
    const receipt = JSON.parse(await readFile(value.receiptPath, 'utf8'));
    receipt.packageFiles = ['scripts/release/package.json'];
    await writeFile(value.receiptPath, `${JSON.stringify(receipt, null, 2)}\n`);

    const result = await verifySelf(keyed(value));
    expect(result.dependencies).toContain('stitchdevkit');
    const inspection = await inspectSelf(keyed(value));
    for (const dependency of inspection.dependencies) {
      expect(dependency.state).toBe('verified');
    }
  });
});

describe('verifySelf run-progress ownership and host isolation', () => {
  function isolatedProgressEnv(progressRoot: string): Record<string, string> {
    return {
      [RUN_PROGRESS_ENVIRONMENT]: formatRunProgressEnvironment({
        root: progressRoot,
        runId: null,
        parentId: null,
        admissionId: null,
        namedRunId: null,
        label: null,
        project: null,
        scope: null,
        visibility: 'private',
      }),
    };
  }

  test('synthetic environment: {} stays isolated under process-level DEVKIT_REFUSE_REAL_NODE_ROOT=1', async () => {
    expect(Bun.env.DEVKIT_REFUSE_REAL_NODE_ROOT).toBe('1');
    const session = await openRunProgress({
      kind: 'verify',
      label: 'gate',
      project: 'synthetic-env-check',
      steps: [{ name: 'unit', wave: 1 }],
      environment: {},
    });
    expect(session.id).toBeNull();
    expect(session.root).toBeNull();

    const value = await accountabilityConsumer();
    expect((await verifySelf({ ...keyed(value), environment: {} })).gates).toBe(
      'executed',
    );
  });

  test('records project from passport (project or repositoryId), falls back to package.json name, or leaves null when undeclared', async () => {
    /* 1. Passport with identity.project */
    const withProject = await accountabilityConsumer();
    await writeFile(
      path.join(withProject.root, '.passport.json'),
      `${JSON.stringify({
        schemaVersion: 1,
        identity: {
          repositoryId: 'example/demo-product',
          project: 'demo-product',
          policy: 'public-source',
        },
      })}\n`,
    );
    const root1 = await tempRoot('verify-progress-project-');
    await verifySelf({ ...keyed(withProject), environment: isolatedProgressEnv(root1) });
    const runs1 = await readRunProgressFiles(root1);
    expect(runs1).toHaveLength(1);
    expect(runs1[0]).toMatchObject({
      kind: 'verify',
      label: 'gate',
      project: 'demo-product',
      cwd: withProject.root,
      status: 'passed',
    });

    /* 2. Passport with only identity.repositoryId */
    const withRepoOnly = await accountabilityConsumer();
    await writeFile(
      path.join(withRepoOnly.root, '.passport.json'),
      `${JSON.stringify({
        schemaVersion: 1,
        identity: {
          repositoryId: 'example/repo-only-service',
          policy: 'public-source',
        },
      })}\n`,
    );
    const root2 = await tempRoot('verify-progress-repo-only-');
    await verifySelf({ ...keyed(withRepoOnly), environment: isolatedProgressEnv(root2) });
    const runs2 = await readRunProgressFiles(root2);
    expect(runs2).toHaveLength(1);
    expect(runs2[0]).toMatchObject({
      kind: 'verify',
      label: 'gate',
      project: 'example/repo-only-service',
      cwd: withRepoOnly.root,
      status: 'passed',
    });

    /* 3. No passport: falls back to package.json name */
    const withPkgOnly = await accountabilityConsumer();
    const pkgData = JSON.parse(
      await readFile(path.join(withPkgOnly.root, 'package.json'), 'utf8'),
    );
    pkgData.name = 'pkg-fallback-app';
    await writeFile(
      path.join(withPkgOnly.root, 'package.json'),
      `${JSON.stringify(pkgData, null, 2)}\n`,
    );
    const root3 = await tempRoot('verify-progress-pkg-only-');
    await verifySelf({ ...keyed(withPkgOnly), environment: isolatedProgressEnv(root3) });
    const runs3 = await readRunProgressFiles(root3);
    expect(runs3).toHaveLength(1);
    expect(runs3[0]).toMatchObject({
      kind: 'verify',
      label: 'gate',
      project: 'pkg-fallback-app',
      cwd: withPkgOnly.root,
      status: 'passed',
    });

    /* 4. Neither passport nor package.json name: leaves project null rather than fabricating one */
    const unnamed = await accountabilityConsumer();
    const unnamedPkg = JSON.parse(
      await readFile(path.join(unnamed.root, 'package.json'), 'utf8'),
    );
    delete unnamedPkg.name;
    await writeFile(
      path.join(unnamed.root, 'package.json'),
      `${JSON.stringify(unnamedPkg, null, 2)}\n`,
    );
    const root4 = await tempRoot('verify-progress-unnamed-');
    await verifySelf({ ...keyed(unnamed), environment: isolatedProgressEnv(root4) });
    const runs4 = await readRunProgressFiles(root4);
    expect(runs4).toHaveLength(1);
    expect(runs4[0]).toMatchObject({
      kind: 'verify',
      label: 'gate',
      project: null,
      cwd: unnamed.root,
      status: 'passed',
    });
  });
});
