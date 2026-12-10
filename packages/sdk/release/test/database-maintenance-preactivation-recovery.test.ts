import { expect, test } from 'bun:test';
import { cp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileSha256, GitShaSchema } from 'stitchdevkit';
import { git } from '../../../../test/fixtures/git.ts';
import { spawnUnderTest } from '../../../../test/fixtures/run-process.ts';
import { DatabaseMaintenanceRecoveryReceiptSchema } from '../src/deployment/database-maintenance-recovery-contract.ts';
import { ReleaseMetadataSchema } from '../src/engine/evidence-schema.ts';
import { ReleaseAttemptSchema } from '../src/engine/outcome-schema.ts';
import {
  previewServingDatabaseMaintenanceRecovery,
  recoverServingDatabaseMaintenance,
} from '../src/transports/database-maintenance-recovery.ts';
import { maintenanceRecoveryTransport } from './fixtures/maintenance-recovery-transport.ts';
import {
  MaintenanceFixtureStateSchema,
  maintenanceVerificationEntrypoint,
} from './fixtures/maintenance-verification-config.ts';
import { maintenanceNativeFixture } from './maintenance-native-fixture.ts';

const { fixture, invoke, result } = maintenanceNativeFixture();

/** The post-mutation answers these tests expect; a pre-mutation closure here is a failure. */
function postMutationReceipt(
  answer: Awaited<ReturnType<typeof recoverServingDatabaseMaintenance>>,
) {
  if (!('databaseMaintenanceRecovery' in answer))
    throw new Error('expected a post-mutation recovery receipt');
  return answer.databaseMaintenanceRecovery;
}

function postMutationPreview(
  answer: Awaited<ReturnType<typeof previewServingDatabaseMaintenanceRecovery>>,
) {
  if (!('databaseMaintenanceRecoveryPreview' in answer))
    throw new Error('expected a post-mutation recovery preview');
  return answer.databaseMaintenanceRecoveryPreview;
}

async function failedBeforeActivation() {
  const original = await fixture();
  const initial = await resultState(original);
  await writeFile(
    original.config.stateFile,
    JSON.stringify({ ...initial, migrations: 1 }),
  );
  await writeFile(original.config.databaseFile, JSON.stringify({ schema: 'new' }));
  const first = await invoke(original);
  if (first.code !== 0) throw new Error(first.stderr);
  const predecessor = await resultState(original);
  await writeFile(path.join(original.publisherRoot, 'next.txt'), 'next revision');
  await git(original.publisherRoot, 'add', 'next.txt');
  await git(original.publisherRoot, 'commit', '-m', 'next revision');
  const sha = GitShaSchema.parse(await git(original.publisherRoot, 'rev-parse', 'HEAD'));
  await git(original.publisherRoot, 'push', 'origin', 'main');
  await git(original.repositoryRoot, 'fetch', original.publisherRoot, 'main:main');
  const f = { ...original, sha, config: { ...original.config, sha } };
  await writeFile(f.config.stateFile, JSON.stringify({ ...predecessor, migrations: 0 }));
  await writeFile(f.config.databaseFile, JSON.stringify({ schema: 'old' }));
  await writeFile(f.configFile, JSON.stringify({ ...f.config, fault: 'before-start' }));
  const failed = await invoke(f);
  if (
    failed.code !== 1 ||
    !failed.stderr.includes('Fixture refused before candidate start')
  )
    throw new Error(`Expected preactivation refusal: ${failed.stderr}`);
  const failure = await result(f);
  const stateRoot = path.join(f.runtimeRoot, 'state');
  const archive = path.join(
    stateRoot,
    'runtime/attempts',
    `${sha}-${failure.attempt.attemptId}.json`,
  );
  const maintenance = path.join(stateRoot, 'runtime/database-maintenance', `${sha}.json`);
  const metadata = path.join(f.runtimeRoot, 'releases', sha, '.release.json');
  const child = spawnUnderTest([process.execPath, '-e', 'setInterval(() => {}, 1000)'], {
    stdout: 'ignore',
    stderr: 'ignore',
  });
  /* One reading: the snapshot schema requires the typed start value to equal `startedAt`. */
  const startedAt = Date.now();
  const restored = Object.fromEntries(
    Object.entries(predecessor.snapshots).map(([name, snapshot]) => [
      name,
      {
        ...snapshot,
        pid: child.pid,
        restartCount: snapshot.restartCount + 1,
        startedAt,
        startTime: {
          status: 'known',
          value: startedAt,
          domain: 'unix-epoch',
          unit: 'milliseconds',
        },
      },
    ]),
  );
  await writeFile(
    f.config.stateFile,
    JSON.stringify({
      ...(await resultState(f)),
      surface: 'inactive',
      processes: predecessor.processes,
      snapshots: restored,
    }),
  );
  await writeFile(f.configFile, JSON.stringify({ ...f.config, fault: 'none' }));
  return {
    ...f,
    servingSha: original.sha,
    failure,
    archive,
    maintenance,
    metadata,
    child,
    hashes: {
      archive: await fileSha256(archive),
      maintenance: await fileSha256(maintenance),
    },
    recover: () =>
      invoke(f, 'recover-database-maintenance', [
        '--sha',
        sha,
        '--attempt',
        failure.attempt.attemptId,
        '--serving-sha',
        original.sha,
      ]),
    async close() {
      child.kill();
      await child.exited;
    },
  };
}

async function resultState(f: Awaited<ReturnType<typeof fixture>>) {
  return MaintenanceFixtureStateSchema.parse(
    JSON.parse(await readFile(f.config.stateFile, 'utf8')),
  );
}

test('authenticates restored predecessor, preserves the failed SQL receipt and admits the same SHA without repeating SQL', async () => {
  const f = await failedBeforeActivation();
  try {
    expect(f.failure.attempt.database.migrationsApplied).toBe(true);
    const recovered = await f.recover();
    if (recovered.code !== 0) throw new Error(recovered.stderr);
    const terminal = JSON.parse(
      recovered.stdout
        .trim()
        .split('\n')
        .findLast((line) => line.startsWith('{"databaseMaintenanceRecovery":')) ?? '{}',
    );
    const receipt = DatabaseMaintenanceRecoveryReceiptSchema.parse(
      terminal.databaseMaintenanceRecovery,
    );
    expect(receipt.source.sha).toBe(f.sha);
    expect(receipt.source.servingSha).toBe(f.servingSha);
    expect(receipt.verification?.sha).toBe(f.servingSha);
    expect(receipt.servingProcessSnapshots?.[f.config.process.name]?.pid).toBe(
      f.child.pid,
    );
    expect(receipt.servingProcessInstances?.[f.config.process.name]).toBeDefined();
    expect(await fileSha256(f.archive)).toBe(f.hashes.archive);
    expect(await fileSha256(f.maintenance)).toBe(f.hashes.maintenance);
    expect((await resultState(f)).migrations).toBe(1);
    const retry = await invoke(f);
    if (retry.code !== 0) throw new Error(retry.stderr);
    expect((await result(f)).attempt.status).toBe('verified');
    expect((await resultState(f)).migrations).toBe(1);
    expect(await fileSha256(f.archive)).toBe(f.hashes.archive);
    expect(await fileSha256(f.maintenance)).toBe(f.hashes.maintenance);
    const fresh = await invoke(f, 'verify');
    if (fresh.code !== 0) throw new Error(fresh.stderr);
    let latest = f;
    const revise = async (revision: string) => {
      await writeFile(path.join(f.publisherRoot, 'next.txt'), revision);
      await git(f.publisherRoot, 'add', 'next.txt');
      await git(f.publisherRoot, 'commit', '-m', revision);
      const sha = GitShaSchema.parse(await git(f.publisherRoot, 'rev-parse', 'HEAD'));
      await git(f.publisherRoot, 'push', 'origin', 'main');
      await git(f.repositoryRoot, 'fetch', f.publisherRoot, 'main:main');
      latest = { ...f, sha, config: { ...f.config, sha } };
      await writeFile(f.configFile, JSON.stringify({ ...latest.config, fault: 'none' }));
    };
    // retainedReleases is 2, so two subsequent releases evict both f.sha and f.servingSha.
    for (let index = 0; index < 2; index += 1) {
      await revise(`later revision ${index}`);
      const next = await invoke(latest);
      if (next.code !== 0) throw new Error(next.stderr);
    }
    expect((await resultState(f)).migrations).toBe(1);
    expect(await fileSha256(f.archive)).toBe(f.hashes.archive);
    expect(await fileSha256(f.maintenance)).toBe(f.hashes.maintenance);

    /* Negative control: a kept rehearsal that no longer matches its receipt proves no end, so GC keeps the record and admission refuses. */
    const keptRehearsal = path.join(
      f.runtimeRoot,
      'state/runtime/database-maintenance-recovery/sources',
      f.sha,
      `${receipt.source.rehearsalDigest}.rehearsal.json`,
    );
    const rehearsal = await readFile(keptRehearsal, 'utf8');
    await writeFile(keptRehearsal, `${rehearsal}\n`);
    const unproven = await invoke(latest, 'gc');
    if (unproven.code !== 0) throw new Error(unproven.stderr);
    for (const sha of [f.sha, f.servingSha])
      expect(
        await Bun.file(
          path.join(f.runtimeRoot, 'releases', sha, '.release.json'),
        ).exists(),
      ).toBe(false);
    expect(await Bun.file(f.maintenance).exists()).toBe(true);
    await revise('revision against a changed rehearsal');
    const tampered = await invoke(latest);
    expect(tampered.code).toBe(1);
    expect(tampered.stderr).toContain('source evidence changed');

    /* The kept rehearsal proves the end again: the next release is admitted, and GC retires record and proof. */
    await writeFile(keptRehearsal, rehearsal);
    await revise('revision with the kept rehearsal restored');
    const admitted = await invoke(latest);
    if (admitted.code !== 0) throw new Error(admitted.stderr);
    const collected = await invoke(latest, 'gc');
    if (collected.code !== 0) throw new Error(collected.stderr);
    expect(collected.stdout).toContain(f.sha.slice(0, 12));
    expect(await Bun.file(f.maintenance).exists()).toBe(false);
    expect(await Bun.file(keptRehearsal).exists()).toBe(false);
  } finally {
    await f.close();
  }
}, 120_000);

type FailedBeforeActivationFixture = Awaited<ReturnType<typeof failedBeforeActivation>>;

interface PreactivationBaseline {
  attemptBytes: string;
  metadataBytes: string;
  configBytes: string;
  stateBytes: string;
  eventsBytes: string;
  verificationBytes: string;
  attemptReportBytes: string;
  packageFile: string;
  packageBytes: Buffer;
  recoveryRoot: string;
  verificationFile: string;
  attemptReportFile: string;
}

async function capturePreactivationBaseline(
  f: FailedBeforeActivationFixture,
): Promise<PreactivationBaseline> {
  const packageFile = path.join(f.runtimeRoot, 'releases', f.sha, 'package.json');
  const recoveryRoot = path.join(
    f.runtimeRoot,
    'state/runtime/database-maintenance-recovery',
  );
  const verificationFile = path.join(
    f.runtimeRoot,
    'state',
    f.project.verificationReportFile,
  );
  const attemptReportFile = path.join(
    f.runtimeRoot,
    'state',
    f.project.attemptReportFile,
  );
  const [
    attemptBytes,
    metadataBytes,
    configBytes,
    stateBytes,
    eventsBytes,
    verificationBytes,
    attemptReportBytes,
    packageBytes,
  ] = await Promise.all([
    readFile(f.archive, 'utf8'),
    readFile(f.metadata, 'utf8'),
    readFile(f.configFile, 'utf8'),
    readFile(f.config.stateFile, 'utf8'),
    readFile(f.config.eventsFile, 'utf8'),
    readFile(verificationFile, 'utf8'),
    readFile(attemptReportFile, 'utf8'),
    readFile(packageFile),
  ]);
  return {
    attemptBytes,
    metadataBytes,
    configBytes,
    stateBytes,
    eventsBytes,
    verificationBytes,
    attemptReportBytes,
    packageFile,
    packageBytes,
    recoveryRoot,
    verificationFile,
    attemptReportFile,
  };
}

async function restorePreactivationBaseline(
  f: FailedBeforeActivationFixture,
  baseline: PreactivationBaseline,
  options: { includeReleaseFiles: boolean },
): Promise<void> {
  await rm(baseline.recoveryRoot, { recursive: true, force: true });
  await Promise.all([
    writeFile(f.archive, baseline.attemptBytes),
    writeFile(f.configFile, baseline.configBytes),
    writeFile(f.config.stateFile, baseline.stateBytes),
    writeFile(f.config.eventsFile, baseline.eventsBytes),
    writeFile(baseline.verificationFile, baseline.verificationBytes),
    writeFile(baseline.attemptReportFile, baseline.attemptReportBytes),
    ...(options.includeReleaseFiles
      ? [
          writeFile(f.metadata, baseline.metadataBytes),
          writeFile(baseline.packageFile, baseline.packageBytes),
        ]
      : []),
  ]);
  expect(await fileSha256(f.archive)).toBe(f.hashes.archive);
  expect(await fileSha256(f.maintenance)).toBe(f.hashes.maintenance);
}

async function assertPreactivationRefusalsAndPublicTransport(
  f: FailedBeforeActivationFixture,
  baseline: PreactivationBaseline,
  transport: { ssh: string; scp: string },
): Promise<void> {
  const attempt = ReleaseAttemptSchema.parse(JSON.parse(baseline.attemptBytes));
  const metadata = ReleaseMetadataSchema.parse(JSON.parse(baseline.metadataBytes));
  const activation = attempt.processActivation;
  if (!activation?.progress) throw new Error('Missing fixture activation checkpoint');

  try {
    for (const modified of [
      ...[
        { ...activation.progress, candidateStart: 'attempted' },
        { ...activation.progress, candidateStart: 'unknown' },
        { ...activation.progress, currentSwitch: 'attempted' },
        { ...activation.progress, currentSwitch: 'completed' },
        { ...activation.progress, activationCompleted: true },
      ].map((progress) => ({ ...activation, progress })),
      { ...activation, progress: undefined },
      { ...activation, observation: 'unknown' },
    ]) {
      await writeFile(
        f.archive,
        JSON.stringify({ ...attempt, processActivation: modified }),
      );
      await writeFile(
        f.metadata,
        JSON.stringify({ ...metadata, processActivation: modified }),
      );
      const refused = await f.recover();
      expect(refused.code).toBe(1);
      expect(refused.stderr).toContain(
        'completed SQL boundary before candidate activation',
      );
      expect((await resultState(f)).surface).toBe('inactive');
    }
    await writeFile(f.archive, baseline.attemptBytes);
    await writeFile(f.metadata, baseline.metadataBytes);
    await writeFile(f.configFile, JSON.stringify({ ...f.config, fault: 'pending' }));
    const partial = await f.recover();
    expect(partial.code).toBe(1);
    expect(partial.stderr).toContain('all sealed migrations');
    expect((await resultState(f)).surface).toBe('active');
    expect(await fileSha256(f.archive)).toBe(f.hashes.archive);
    expect(await fileSha256(f.maintenance)).toBe(f.hashes.maintenance);
  } finally {
    await restorePreactivationBaseline(f, baseline, { includeReleaseFiles: true });
  }

  try {
    await writeFile(baseline.packageFile, `${baseline.packageBytes.toString()}\n`);
    const changed = await f.recover();
    expect(changed.code).toBe(1);
    expect(changed.stderr).toContain('candidate identity files changed');
    await writeFile(baseline.packageFile, baseline.packageBytes);

    const deadChild = spawnUnderTest([process.execPath, '-e', ''], {
      stdout: 'ignore',
      stderr: 'ignore',
    });
    try {
      await deadChild.exited;
    } finally {
      deadChild.kill();
      await deadChild.exited;
    }
    const currentState = await resultState(f);
    const staleSnapshots = Object.fromEntries(
      Object.entries(currentState.snapshots).map(([name, snapshot]) => [
        name,
        { ...snapshot, pid: deadChild.pid },
      ]),
    );
    await writeFile(
      f.config.stateFile,
      JSON.stringify({ ...currentState, snapshots: staleSnapshots }),
    );
    const stale = await f.recover();
    expect(stale.code).toBe(1);
    expect(stale.stderr).toContain('native instance');
    expect((await resultState(f)).surface).toBe('inactive');
    expect(await fileSha256(f.archive)).toBe(f.hashes.archive);
  } finally {
    await restorePreactivationBaseline(f, baseline, { includeReleaseFiles: true });
  }

  try {
    const receipt = postMutationReceipt(
      await recoverServingDatabaseMaintenance({
        config: {
          project: f.project,
          projectRoot: f.publisherRoot,
          runnerEntrypoint: maintenanceVerificationEntrypoint(),
          artifactRoot: path.join(f.root, 'artifact'),
        },
        sha: f.sha,
        servingSha: f.servingSha,
        attemptId: f.failure.attempt.attemptId,
        executables: transport,
      }),
    );
    expect(receipt.status).toBe('verified');
    expect(receipt.source.sha).toBe(f.sha);
    expect(receipt.source.servingSha).toBe(f.servingSha);
    expect(receipt.verification?.sha).toBe(f.servingSha);
    expect(await fileSha256(f.archive)).toBe(f.hashes.archive);
    expect(await fileSha256(f.maintenance)).toBe(f.hashes.maintenance);
  } finally {
    await restorePreactivationBaseline(f, baseline, { includeReleaseFiles: true });
  }
}

async function assertRetiredReleasePublicTransport(
  f: FailedBeforeActivationFixture,
  baseline: PreactivationBaseline,
  rebuilt: string,
  transport: { ssh: string; scp: string },
): Promise<void> {
  try {
    const request = {
      config: {
        project: f.project,
        projectRoot: f.publisherRoot,
        runnerEntrypoint: maintenanceVerificationEntrypoint(),
        artifactRoot: path.join(f.root, 'artifact'),
      },
      sha: f.sha,
      servingSha: f.servingSha,
      attemptId: f.failure.attempt.attemptId,
      retiredReleaseRoot: rebuilt,
      executables: transport,
    };
    const preview = postMutationPreview(
      await previewServingDatabaseMaintenanceRecovery(request),
    );
    expect(preview.source.retiredRelease).toBe(true);
    expect(preview.servingSha).toBe(f.servingSha);
    const receipt = postMutationReceipt(await recoverServingDatabaseMaintenance(request));
    expect(receipt.status).toBe('verified');
    expect(receipt.source.retiredRelease).toBe(true);
    expect(receipt.verification?.sha).toBe(f.servingSha);
  } finally {
    await restorePreactivationBaseline(f, baseline, { includeReleaseFiles: false });
  }
}

async function assertRetiredReleaseCliAndAdmission(
  f: FailedBeforeActivationFixture,
  rebuilt: string,
): Promise<void> {
  const arguments_ = [
    '--sha',
    f.sha,
    '--attempt',
    f.failure.attempt.attemptId,
    '--serving-sha',
    f.servingSha,
  ];
  const withoutFlag = await invoke(f, 'recover-database-maintenance', arguments_);
  expect(withoutFlag.code).toBe(1);
  const preview = await invoke(f, 'recover-database-maintenance', [
    ...arguments_,
    '--release-retired',
    '--release-root',
    rebuilt,
    '--dry-run',
  ]);
  if (preview.code !== 0) throw new Error(preview.stderr);
  const admitted = JSON.parse(
    preview.stdout
      .trim()
      .split('\n')
      .findLast((line) => line.startsWith('{"databaseMaintenanceRecoveryPreview":')) ??
      '{}',
  );
  expect(admitted.databaseMaintenanceRecoveryPreview.source.retiredRelease).toBe(true);
  expect(admitted.databaseMaintenanceRecoveryPreview.databaseReady).toBe(true);
  expect(
    await Bun.file(
      path.join(
        f.runtimeRoot,
        'state/runtime/database-maintenance-recovery',
        `${f.sha}.json`,
      ),
    ).exists(),
  ).toBe(false);
  expect((await resultState(f)).surface).toBe('inactive');
  const identityFile = path.join(rebuilt, 'package.json');
  const identityBytes = await readFile(identityFile);
  await writeFile(identityFile, `${identityBytes.toString()}\n`);
  const foreign = await invoke(f, 'recover-database-maintenance', [
    ...arguments_,
    '--release-retired',
    '--release-root',
    rebuilt,
  ]);
  expect(foreign.code).toBe(1);
  expect(foreign.stderr).toContain('candidate identity files changed');
  await writeFile(identityFile, identityBytes);
  const recovered = await invoke(f, 'recover-database-maintenance', [
    ...arguments_,
    '--release-retired',
    '--release-root',
    rebuilt,
  ]);
  if (recovered.code !== 0) throw new Error(recovered.stderr);
  const receipt = DatabaseMaintenanceRecoveryReceiptSchema.parse(
    JSON.parse(
      recovered.stdout
        .trim()
        .split('\n')
        .findLast((line) => line.startsWith('{"databaseMaintenanceRecovery":')) ?? '{}',
    ).databaseMaintenanceRecovery,
  );
  expect(receipt.source.retiredRelease).toBe(true);
  expect(receipt.source.metadataDigest).toBeUndefined();
  expect(await fileSha256(f.archive)).toBe(f.hashes.archive);
  expect(await fileSha256(f.maintenance)).toBe(f.hashes.maintenance);
  /* The receipt binds the attempt by digest: a changed attempt refuses the next release, the same bytes admit it. */
  const attemptBytes = await readFile(f.archive);
  await writeFile(f.archive, `${attemptBytes.toString()} `);
  await writeFile(path.join(f.publisherRoot, 'next.txt'), 'revision after recovery');
  await git(f.publisherRoot, 'add', 'next.txt');
  await git(f.publisherRoot, 'commit', '-m', 'revision after recovery');
  const sha = GitShaSchema.parse(await git(f.publisherRoot, 'rev-parse', 'HEAD'));
  await git(f.publisherRoot, 'push', 'origin', 'main');
  await git(f.repositoryRoot, 'fetch', f.publisherRoot, 'main:main');
  const later = { ...f, sha, config: { ...f.config, sha } };
  await writeFile(f.configFile, JSON.stringify({ ...later.config, fault: 'none' }));
  const tampered = await invoke(later);
  expect(tampered.code).toBe(1);
  expect(tampered.stderr).toContain('source evidence changed');
  await writeFile(f.archive, attemptBytes);
  const next = await invoke(later);
  if (next.code !== 0) throw new Error(next.stderr);
}

test('refuses ambiguous activation checkpoints, partial SQL, changed sealed source and dead predecessor identity, then recovers via public transport and retired-release paths', async () => {
  const f = await failedBeforeActivation();
  try {
    const baseline = await capturePreactivationBaseline(f);
    const transport = await maintenanceRecoveryTransport(f);
    await assertPreactivationRefusalsAndPublicTransport(f, baseline, transport);
    const rebuilt = path.join(f.root, 'rebuilt-from-commit');
    await cp(path.join(f.runtimeRoot, 'releases', f.sha), rebuilt, { recursive: true });
    await rm(path.join(f.runtimeRoot, 'releases', f.sha), { recursive: true });
    await assertRetiredReleasePublicTransport(f, baseline, rebuilt, transport);
    await assertRetiredReleaseCliAndAdmission(f, rebuilt);
  } finally {
    await f.close();
  }
}, 240_000);
