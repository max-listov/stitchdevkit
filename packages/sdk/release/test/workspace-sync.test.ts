import { describe, expect, test } from 'bun:test';
import { rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  runStageCommand,
  STAGE_OUTPUT_MAX_BYTES,
  STAGE_QUERY_TIMEOUT_MS,
} from '../src/engine/command.ts';
import { createReleaseLayout } from '../src/engine/layout.ts';
import { ReleaseOptionsSchema } from '../src/engine/options-schema.ts';
import { syncDeclaredWorkspace } from '../src/engine/stages/workspace.ts';
import { boundReleaseProject } from './fixtures/bound-release-project.ts';
import { createReleaseFixture } from './project-fixture.ts';

async function fixtureWithWorkspace() {
  const fixture = await createReleaseFixture();
  const workspacePath = path.join(fixture.root, 'workspace');
  const project = boundReleaseProject({
    ...fixture.project,
    workspace: { path: workspacePath },
  });
  const options = ReleaseOptionsSchema.parse({
    command: 'verify',
    sha: fixture.sha,
    project,
  });
  const layout = createReleaseLayout(options);
  return { fixture, workspacePath, project, options, layout };
}

async function cloneWorkspace(repositoryRoot: string, workspacePath: string) {
  await runStageCommand({
    command: 'git',
    args: ['clone', repositoryRoot, workspacePath],
    cwd: path.dirname(workspacePath),
    descendants: 'terminate-after-leader',
    timeoutMs: STAGE_QUERY_TIMEOUT_MS,
    output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'require-zero' },
  });
}

describe('declared workspace sync', () => {
  test('fast-forwards a clean clone and records every honest skip', async () => {
    const { fixture, workspacePath, options, layout } = await fixtureWithWorkspace();

    /* No clone yet: recorded, not invented. */
    expect(await syncDeclaredWorkspace(options, layout)).toMatchObject({
      status: 'skipped-missing',
    });

    await cloneWorkspace(layout.repositoryRoot, workspacePath);
    expect(await syncDeclaredWorkspace(options, layout)).toMatchObject({
      schemaVersion: 2,
      status: 'synced',
      detail: {
        reason: 'synced',
        workspaceHead: fixture.sha,
        requestedSha: fixture.sha,
      },
    });
    const head = (
      await runStageCommand({
        command: 'git',
        args: ['rev-parse', 'HEAD'],
        cwd: workspacePath,
        descendants: 'terminate-after-leader',
        timeoutMs: STAGE_QUERY_TIMEOUT_MS,
        output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'require-zero' },
      })
    ).stdout;
    expect(head).toBe(fixture.sha);

    /* A dirty clone contains an uncaptured workspace revision and is never touched. */
    await writeFile(path.join(workspacePath, 'workspace-change.txt'), 'in progress');
    expect(await syncDeclaredWorkspace(options, layout)).toMatchObject({
      status: 'skipped-dirty',
      detail: {
        reason: 'dirty',
        statusLines: ['?? workspace-change.txt'],
        statusLineCount: 1,
        workspaceHead: fixture.sha,
        previousSuccessfulSync: { sha: fixture.sha },
      },
    });
    for (let index = 0; index < 25; index += 1) {
      await writeFile(
        path.join(workspacePath, `extra-${index.toString().padStart(2, '0')}.txt`),
        'untracked',
      );
    }
    const repeated = await syncDeclaredWorkspace(options, layout);
    expect(repeated).toMatchObject({
      status: 'skipped-dirty',
      detail: {
        statusLineCount: 26,
        previousOutcome: { status: 'skipped-dirty', reason: 'dirty' },
      },
    });
    expect(repeated?.detail.statusLines).toHaveLength(20);
    for (let index = 0; index < 25; index += 1) {
      await rm(
        path.join(workspacePath, `extra-${index.toString().padStart(2, '0')}.txt`),
      );
    }
    await rm(path.join(workspacePath, 'workspace-change.txt'));

    /* A snapshot release is not on the branch and cannot move the clone. */
    const snapshotOptions = ReleaseOptionsSchema.parse({
      command: 'verify',
      sha: fixture.sha,
      project: options.project,
      snapshotBase: fixture.sha,
      snapshotParent: fixture.sha,
    });
    expect(await syncDeclaredWorkspace(snapshotOptions, layout)).toMatchObject({
      status: 'skipped-snapshot',
    });

    /* A clone parked on another branch belongs to its owner. */
    await runStageCommand({
      command: 'git',
      args: ['checkout', '-b', 'experiment'],
      cwd: workspacePath,
      descendants: 'terminate-after-leader',
      timeoutMs: STAGE_QUERY_TIMEOUT_MS,
      output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'require-zero' },
    });
    expect(await syncDeclaredWorkspace(options, layout)).toMatchObject({
      status: 'skipped-branch',
    });
  });

  test('returns null without a workspace declaration', async () => {
    const fixture = await createReleaseFixture();
    const options = ReleaseOptionsSchema.parse({
      command: 'verify',
      sha: fixture.sha,
      project: boundReleaseProject(fixture.project),
    });
    expect(await syncDeclaredWorkspace(options, createReleaseLayout(options))).toBeNull();
  });
});
