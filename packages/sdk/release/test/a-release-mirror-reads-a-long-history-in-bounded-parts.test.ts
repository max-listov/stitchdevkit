import { describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { chmod, mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { releaseRuntimeRoot } from '../src/contract/project-schema.ts';
import { STAGE_OUTPUT_MAX_BYTES } from '../src/engine/command.ts';
import { ReleaseAttemptSchema } from '../src/engine/outcome-schema.ts';
import { runMirrorSync } from '../src/transports/mirror-sync.ts';
import { createLoopbackDeployFixture } from './fixtures/loopback-host.ts';

const SHA = 'a'.repeat(40);
/** Every fifth attempt failed; the rest were verified. */
const STATUSES: readonly ('verified' | 'failed')[] = ['verified', 'failed'];

/** The attempt id of the `index`th attempt: ids are UUIDs, and these sort as they were made. */
const attemptIdOf = (index: number) =>
  `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`;

/** A finished (or running) attempt of the kind the mirror shows, padded to `bytes` with whitespace. */
function attemptFile(input: {
  attemptId: string;
  status: 'verified' | 'failed' | 'running';
  minute: number;
  bytes: number;
}): string {
  const at = (second: number) =>
    new Date(Date.UTC(2026, 10, 1, 0, input.minute, second)).toISOString();
  const value = ReleaseAttemptSchema.parse({
    schemaVersion: 2,
    attemptId: input.attemptId,
    invocationId: randomUUID(),
    observation: {
      schemaVersion: 1,
      projectId: 'loopback',
      deploymentId: 'primary',
      environment: 'production',
    },
    command: 'auto',
    sha: SHA,
    previousSha: null,
    currentSha: null,
    status: input.status,
    stage: input.status === 'failed' ? 'preflight' : 'verify',
    startedAt: at(0),
    finishedAt: input.status === 'running' ? null : at(30),
    transitionAt: at(30),
    transitionOrdinal: 3,
    failureCount: input.status === 'failed' ? 1 : 0,
    failureKind: input.status === 'failed' ? 'command-failed' : null,
    recovery: 'not-needed',
    candidateDigest: null,
    candidateReused: false,
    database: {
      mode: 'skipped-no-impact',
      stageEntered: false,
      pendingDetected: false,
      pendingFingerprint: null,
      migrationsApplied: false,
      seedExecuted: false,
      mutationPossible: false,
    },
    plan: null,
    gateEvidence: null,
    processActivation: null,
    stages: [],
    cleanup: null,
    freshVerification: null,
    releaseContent: { status: 'unavailable', reason: 'source-not-captured' },
    slowestCommands: [],
    gateCaches: [],
    buildCaches: [],
  });
  const text = JSON.stringify(value);
  return `${text}${' '.repeat(Math.max(0, input.bytes - text.length))}`;
}

/**
 * A `gh` that keeps deployments as GitHub does: created ones are listed back 100 to a page, and
 * a deployment's statuses are its own. Every call is logged.
 */
async function githubWithDeployments(root: string): Promise<string> {
  const state = path.join(root, 'github');
  await mkdir(state, { recursive: true });
  const script = `#!/usr/bin/env bash
state=${JSON.stringify(state)}
printf '%s\\n' "$*" >> "$state/calls"
endpoint="$2"; body=""
if [ "$3" = "--input" ]; then body="$(cat "$4")"; fi
case "$endpoint" in
  *'/statuses?per_page=1')
    id="\${endpoint#*/deployments/}"; id="\${id%%/*}"
    if [ -f "$state/status-$id" ]; then printf '[{"state":"%s"}]\\n' "$(cat "$state/status-$id")"; else echo '[]'; fi ;;
  *'/statuses')
    id="\${endpoint#*/deployments/}"; id="\${id%%/*}"
    printf '%s' "$body" | grep -o '"state":"[a-z]*"' | cut -d'"' -f4 > "$state/status-$id"; echo '{}' ;;
  *'deployments?environment='*)
    page="\${endpoint##*page=}"; first=$(( (page - 1) * 100 + 1 )); last=$(( page * 100 ))
    printf '['; [ -f "$state/deployments" ] && sed -n "\${first},\${last}p" "$state/deployments" | paste -sd, -; echo ']' ;;
  *'/deployments')
    id=$(( $( [ -f "$state/deployments" ] && wc -l < "$state/deployments" || echo 0 ) + 1 ))
    attempt=$(printf '%s' "$body" | grep -o '"devkitAttemptId":"[^"]*"' | cut -d'"' -f4)
    printf '{"id":%s,"sha":"${SHA}","created_at":"2026-11-01T00:00:00.000Z","payload":{"devkitAttemptId":"%s"}}\\n' "$id" "$attempt" >> "$state/deployments"
    printf '{"id":%s}\\n' "$id" ;;
  *) echo '{}' ;;
esac
`;
  const executable = path.join(root, 'gh-deployments');
  await writeFile(executable, script);
  await chmod(executable, 0o755);
  return executable;
}

/** The loopback `ssh`, counting the reads the reconciliation makes of the host. */
async function countingSsh(root: string, ssh: string): Promise<string> {
  const executable = path.join(root, 'ssh-counting');
  await writeFile(
    executable,
    `#!/usr/bin/env bash\nprintf 'read\\n' >> ${JSON.stringify(path.join(root, 'ssh-reads'))}\nexec ${JSON.stringify(ssh)} "$@"\n`,
  );
  await chmod(executable, 0o755);
  return executable;
}

describe('a release mirror reads a host history larger than one read', () => {
  test('mirrors every terminal attempt once, names the files it cannot read, and repeats without duplicates', async () => {
    const fixture = await createLoopbackDeployFixture();
    const config = {
      ...fixture.config,
      project: {
        ...fixture.config.project,
        mirror: {
          repository: 'example/loopback',
          workflow: 'release-watch.yml',
          environment: 'production',
        },
      },
    };
    const attempts = path.join(
      releaseRuntimeRoot(fixture.config.project),
      'state/runtime/attempts',
    );
    await mkdir(attempts, { recursive: true });
    /* 104 finished attempts of 16 KiB, more than a page of deployments and 1.6 MiB in all. */
    const finished = Array.from({ length: 104 }, (_, index) => ({
      attemptId: attemptIdOf(index),
      status: STATUSES[index % 5 === 4 ? 1 : 0] ?? 'verified',
    }));
    for (const [index, attempt] of finished.entries())
      await writeFile(
        path.join(attempts, `${SHA}-${attempt.attemptId}.json`),
        attemptFile({ ...attempt, minute: index, bytes: 16 * 1024 }),
      );
    await writeFile(
      path.join(attempts, `${SHA}-attempt-running.json`),
      attemptFile({
        attemptId: attemptIdOf(200),
        status: 'running',
        minute: 200,
        bytes: 512,
      }),
    );
    await writeFile(
      path.join(attempts, `${SHA}-attempt-torn.json`),
      '{"schemaVersion":2,',
    );
    await writeFile(
      path.join(attempts, `${SHA}-attempt-huge.json`),
      attemptFile({
        attemptId: attemptIdOf(300),
        status: 'verified',
        minute: 300,
        bytes: STAGE_OUTPUT_MAX_BYTES / 2 + 1,
      }),
    );
    const history = (await readdir(attempts)).length;
    let total = 0;
    for (const name of await readdir(attempts))
      total += (await stat(path.join(attempts, name))).size;
    expect(total).toBeGreaterThan(2 * STAGE_OUTPUT_MAX_BYTES);
    const gh = await githubWithDeployments(fixture.root);
    const ssh = await countingSsh(fixture.root, fixture.executables.ssh);

    const first = await runMirrorSync(config, { ssh, gh });

    expect(first).toMatchObject({ inspected: 104, created: 104, completed: 104 });
    expect(first.skipped).toEqual([
      { file: `${SHA}-attempt-huge.json`, reason: 'too-large' },
      { file: `${SHA}-attempt-torn.json`, reason: 'unreadable' },
    ]);
    const deployments = (
      await readFile(path.join(fixture.root, 'github/deployments'), 'utf8')
    )
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line).payload.devkitAttemptId);
    expect(deployments.toSorted()).toEqual(finished.map((attempt) => attempt.attemptId));
    /* The last success and the last failure carry their own terminal status. */
    const statusOf = async (attemptId: string) =>
      readFile(
        path.join(fixture.root, `github/status-${deployments.indexOf(attemptId) + 1}`),
        'utf8',
      );
    expect((await statusOf(attemptIdOf(103))).trim()).toBe('success');
    expect((await statusOf(attemptIdOf(99))).trim()).toBe('error');
    /*
     * One question to the node (apps deployment-attempts): the node reads the history under the
     * root it holds and answers the records only, so 1.6 MiB of attempts never crosses the wire.
     */
    const reads = (await readFile(path.join(fixture.root, 'ssh-reads'), 'utf8'))
      .trim()
      .split('\n');
    expect(reads).toHaveLength(1);

    const second = await runMirrorSync(config, { ssh, gh });

    expect(second).toMatchObject({ inspected: 104, created: 0, completed: 0 });
    expect(
      (await readFile(path.join(fixture.root, 'github/deployments'), 'utf8'))
        .trim()
        .split('\n'),
    ).toHaveLength(104);
    /* Nothing on the host was changed by either reconciliation. */
    expect((await readdir(attempts)).length).toBe(history);
  }, 60_000);
});
