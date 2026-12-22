import { chmod, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../../test/fixtures/temp-root.ts';
import { defineReleaseDeployConfig } from '../../src/contract/deploy-config.ts';
import type { ReleaseObservationIdentity } from '../../src/contract/observation.ts';
import { ReleaseAttemptSchema } from '../../src/engine/outcome-schema.ts';
import type { ProcessActivationEvidence } from '../../src/process/process-activation.ts';
import { nodeHoldingDeployment } from './node-holding-deployment.ts';
import { VERIFY_HOST_IDENTITY, verifyHostProject } from './verify-host-project.ts';

const tempRoot = temporaryRoots();

export const SHA = 'a'.repeat(40);
export const ATTEMPT_ID = '11111111-1111-4111-8111-111111111111';
export const STALE_INVOCATION_ID = '00000000-0000-4000-8000-000000000000';
export const INVOCATION_PLACEHOLDER = '__INVOCATION_ID__';

export function buildAttemptTemplate(overrides: {
  status: 'verified' | 'failed';
  failureDetail: string | null;
  invocationId?: string | null;
  attemptId?: string;
  previousSha?: string | null;
  processActivation?: ProcessActivationEvidence | null;
  observation?: ReleaseObservationIdentity | null;
}) {
  const now = new Date().toISOString();
  const placeholderId = '99999999-9999-4999-8999-999999999999';
  const validated = ReleaseAttemptSchema.parse({
    schemaVersion: 2,
    attemptId: overrides.attemptId ?? ATTEMPT_ID,
    invocationId:
      overrides.invocationId === INVOCATION_PLACEHOLDER
        ? placeholderId
        : (overrides.invocationId ?? null),
    releaseContent: { status: 'unavailable', reason: 'source-not-captured' },
    prepareOperations: [],
    prepareCommands: { count: 0, totalDurationMs: 0, totalWaitMs: 0 },
    observation: overrides.observation ?? null,
    availability: {
      status: 'not-measured',
      targetBindingStrategy: 'disruptive',
      interruptionMs: null,
    },
    command: 'verify',
    sha: SHA,
    previousSha: overrides.previousSha === undefined ? SHA : overrides.previousSha,
    currentSha: SHA,
    status: overrides.status,
    stage: 'verify',
    startedAt: now,
    finishedAt: now,
    failureCount: overrides.status === 'failed' ? 1 : 0,
    failureKind: overrides.status === 'failed' ? 'Error' : null,
    failureDetail: overrides.failureDetail,
    transitionAt: now,
    transitionOrdinal: 0,
    recovery: 'not-needed',
    recoverySteps: [],
    recoveryReasons: [],
    releaseIntent: { status: 'not-provided' },
    candidateDigest: null,
    servingDigest: null,
    publication: null,
    candidateReused: false,
    candidateSealReused: null,
    database: {
      mode: 'executed',
      strategy: 'legacy',
      ordering: 'build-before-migrate',
      stageEntered: false,
      pendingDetected: false,
      pendingFingerprint: null,
      migrationsApplied: false,
      restorePoint: null,
      safety: null,
      maintenance: null,
      transition: null,
      seedExecuted: false,
      mutationPossible: false,
    },
    contentProgress: null,
    content: null,
    plan: null,
    gateEvidence: null,
    processActivation: overrides.processActivation ?? null,
    plannedStages: ['verify'],
    stages: [{ id: 'verify', startedAt: now, finishedAt: now, durationMs: 0 }],
    cleanup: null,
    freshVerification: null,
    snapshotBase: null,
    snapshotParent: null,
    workspace: null,
    coldPrepare: null,
    prepareCache: null,
    slowestCommands: [],
    gateCaches: [],
    buildCaches: [],
    buildInputFingerprints: {},
    abandonment: null,
    lifecycleNotification: { delivery: 'not-configured', detail: null },
    invocationIndexFailure: null,
    observationFailure: null,
    logArtifacts: [],
    probeAttempts: {},
    probeAttemptEvidence: {},
  });
  const text = JSON.stringify(validated);
  return overrides.invocationId === INVOCATION_PLACEHOLDER
    ? text.replace(placeholderId, INVOCATION_PLACEHOLDER)
    : text;
}

export async function createFakeVerifyHost(scenario: {
  verifyExitCode: number;
  verifyStderr: string;
  attemptTemplate?: string | null;
  writeAttemptDuringVerify?: boolean;
}) {
  const root = await tempRoot('deploy-verify-reporting-');
  const projectRoot = path.join(root, 'project');
  const runtimeRoot = path.join(root, 'runtime');
  const binRoot = path.join(root, 'bin');
  await mkdir(path.join(projectRoot, 'scripts'), { recursive: true });
  await mkdir(path.join(runtimeRoot, 'state/runtime'), { recursive: true });
  await mkdir(binRoot, { recursive: true });
  await writeFile(path.join(projectRoot, 'scripts/runner.ts'), "console.log('ok');\n");
  const attemptFile = path.join(runtimeRoot, 'state/runtime/attempt.json');
  const templateFile = path.join(root, 'attempt.template.json');
  if (scenario.attemptTemplate !== undefined && scenario.attemptTemplate !== null) {
    if (scenario.writeAttemptDuringVerify) {
      await writeFile(templateFile, scenario.attemptTemplate);
    } else {
      await writeFile(attemptFile, scenario.attemptTemplate);
    }
  }

  /* The node answers its evidence from the root it holds; the rest of the host is scripted here. */
  const node = await nodeHoldingDeployment({
    root,
    identity: VERIFY_HOST_IDENTITY,
    runtimeRoot,
  });
  const sshPath = path.join(binRoot, 'ssh');
  const scpPath = path.join(binRoot, 'scp');
  await writeFile(
    sshPath,
    `#!/usr/bin/env bash
set -euo pipefail
cmd="\${@: -1}"
if [[ "$cmd" == *"release-current"* ]]; then
  printf '%s %s\\n' '${SHA}' '${SHA}'
  exit 0
fi
if [[ "$cmd" == *"install -d"* ]] || [[ "$cmd" == *"rm -rf"* ]]; then
  exit 0
fi
if [[ "$cmd" == *"release-runner.js verify"* ]]; then
  if [ -f ${JSON.stringify(templateFile)} ]; then
    inv_id=""
    if [[ "$cmd" =~ --invocation-id[[:space:]]+([0-9a-fA-F-]+) ]]; then
      inv_id="\${BASH_REMATCH[1]}"
    fi
    if [ -n "$inv_id" ]; then
      python3 -c 'import pathlib, sys; pathlib.Path(sys.argv[2]).write_text(pathlib.Path(sys.argv[1]).read_text().replace(sys.argv[3], sys.argv[4]))' ${JSON.stringify(templateFile)} ${JSON.stringify(attemptFile)} ${JSON.stringify(INVOCATION_PLACEHOLDER)} "$inv_id"
    fi
  fi
  if [ -n ${JSON.stringify(scenario.verifyStderr)} ]; then
    printf '%s\\n' ${JSON.stringify(scenario.verifyStderr)} >&2
  fi
  exit ${scenario.verifyExitCode}
fi
if [[ "$cmd" == *"'release-transition'"* ]]; then
  exec bash -c "$cmd"
fi
if [[ "$cmd" == "'apps' "* ]]; then
  exec ${JSON.stringify(node.ssh)} "$@"
fi
exit 0
`,
  );
  await writeFile(scpPath, '#!/usr/bin/env bash\nexit 0\n');
  await chmod(sshPath, 0o755);
  await chmod(scpPath, 0o755);

  const config = defineReleaseDeployConfig({
    project: verifyHostProject(runtimeRoot),
    projectRoot,
    artifactRoot: path.join(projectRoot, '.release-artifacts'),
    runnerEntrypoint: path.join(projectRoot, 'scripts/runner.ts'),
  });

  return {
    root,
    projectRoot,
    runtimeRoot,
    binRoot,
    config,
    executables: { ssh: sshPath, scp: scpPath },
  };
}
