import { describe, expect, test } from 'bun:test';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { appendMirrorAttempt } from '../scripts/release-mirror-contract.ts';
import {
  floatingActions,
  readWorkflow,
  shellOf,
  stepsOf,
  stringsIn,
} from './fixtures/workflow.ts';

const ciPath = path.resolve(import.meta.dir, '../.github/workflows/ci.yml');
const mirrorPath = path.resolve(import.meta.dir, '../.github/workflows/mirror.yml');
const stitchkitLatestPath = path.resolve(
  import.meta.dir,
  '../.github/workflows/stitchkit-latest.yml',
);
const npmPublishPath = path.resolve(
  import.meta.dir,
  '../.github/workflows/npm-publish.yml',
);
const consumerRegistryPath = path.resolve(
  import.meta.dir,
  '../.github/consumer-canaries.json',
);
const consumerCanaryPath = path.resolve(import.meta.dir, '../scripts/consumer-canary.ts');

const consumerTemplatePath = path.resolve(
  import.meta.dir,
  '../packages/sdk/release/templates/github-actions/devkit-release.yml',
);

/** The actions of one workflow, each by a full commit SHA. */
async function expectPinnedActions(workflowPath: string): Promise<void> {
  const workflow = await readWorkflow(workflowPath);
  expect(
    stepsOf(workflow).filter((step) => step.uses !== undefined).length,
  ).toBeGreaterThan(0);
  expect(floatingActions(workflow)).toEqual([]);
}

describe('DevKit release workflows', () => {
  test('optional CI runs by manual workflow_dispatch without push or pull_request triggers', async () => {
    const workflow = await readWorkflow(ciPath);

    /* The events it listens to, by name: manual dispatch only. */
    expect(Object.keys(workflow.on).sort()).toEqual(['workflow_dispatch']);
    const text = stringsIn(workflow);
    expect(text.filter((value) => value.includes('github.ref'))).toEqual([]);
    expect(text.filter((value) => value.includes('github.event_name'))).toEqual([]);
    const steps = stepsOf(workflow);
    const gateCommand = 'sudo env "PATH=$PATH" bun run gates';
    expect(steps.filter((step) => step.run === gateCommand)).toHaveLength(1);
    const pm2 = steps.findIndex((step) =>
      /^bun install --global pm2@\d+\.\d+\.\d+$/.test(step.run ?? ''),
    );
    expect(pm2).toBeGreaterThanOrEqual(0);
    expect(pm2).toBeLessThan(steps.findIndex((step) => step.run === gateCommand));
    expect(steps.filter((step) => step.run === 'bun run release:smoke')).toHaveLength(1);
    await expectPinnedActions(ciPath);
  });

  test('the StitchKit lane is a scheduled or manual witness that runs the lane command once', async () => {
    const workflow = await readWorkflow(stitchkitLatestPath);

    expect(Object.keys(workflow.on).sort()).toEqual(['schedule', 'workflow_dispatch']);
    const steps = stepsOf(workflow);
    expect(
      steps.filter((step) => step.run === 'bun run stitchkit:latest-lane'),
    ).toHaveLength(1);
    await expectPinnedActions(stitchkitLatestPath);
  });

  test('the pin check flags a floating action and passes a pinned one', async () => {
    expect(floatingActions(await readWorkflow(consumerTemplatePath))).toEqual([
      'actions/checkout@v7',
      'oven-sh/setup-bun@v2',
    ]);
    expect(floatingActions(await readWorkflow(ciPath))).toEqual([]);
  });

  test('external workflow is a post-verdict mirror, never the canonical transaction', async () => {
    const workflow = await readWorkflow(mirrorPath);
    const shell = shellOf(workflow);

    expect(workflow.name).toBe('Mirror canonical release');
    expect(Object.keys(workflow.on)).toEqual(['workflow_dispatch']);
    expect(JSON.stringify(workflow.on)).toContain('receipt_digest');
    expect(shell).not.toContain('bun run gates');
    expect(shell).not.toContain('check-runs');
    expect(stepsOf(workflow).filter((step) => step.name === 'Promote release')).toEqual(
      [],
    );
    expect(shell).toContain('git ls-remote --tags origin "refs/tags/$' + '{tag}"');
    expect(shell).not.toContain('git tag -a');
    expect(shell).not.toContain('gh release create');
    /*
     * The tag is read back with git rather than through the REST API: the same
     * token whose push had just succeeded was refused the read, which left a
     * tag with no release behind it.
     */
    expect(shell).not.toContain('git/ref/tags/');
    expect(shell).toContain('test "$(git cat-file -t "refs/tags/$' + '{tag}")" = tag');
    expect(shell).toContain(
      'test "$(git rev-parse "refs/tags/$' + '{tag}^{commit}")" = "$CANDIDATE_SHA"',
    );
    expect(shell).toContain('[[ "$RECEIPT_DIGEST" =~ ^[0-9a-f]{64}$ ]]');
    expect(shell).toContain('test "$(find "$download_root"');
    await expectPinnedActions(mirrorPath);
  });

  test('mirror retries retain typed bounded history and converge exactly', () => {
    const pending = appendMirrorAttempt({
      previous: null,
      status: 'mirror-pending',
      version: '0.17.18',
      receiptDigest: 'a'.repeat(64),
      tagObject: 'b'.repeat(40),
      startedAt: '2026-08-23T10:00:00.000Z',
      finishedAt: '2026-08-23T10:00:01.000Z',
      message: 'forge unavailable',
    });
    expect(pending.nextRetryAt).toBe('2026-08-23T10:00:31.000Z');
    const mirrored = appendMirrorAttempt({
      previous: pending,
      status: 'mirrored',
      version: '0.17.18',
      receiptDigest: 'a'.repeat(64),
      tagObject: 'b'.repeat(40),
      startedAt: '2026-08-23T10:00:31.000Z',
      finishedAt: '2026-08-23T10:00:35.000Z',
    });
    expect(mirrored.status).toBe('mirrored');
    expect(mirrored.nextRetryAt).toBeNull();
    expect(mirrored.attempts).toHaveLength(2);
  });

  test('npm OIDC publication workflow is manual, pinned, targets npm-production and publishes only from dist/npm-package', async () => {
    const workflow = await readWorkflow(npmPublishPath);
    const shell = shellOf(workflow);
    expect(Object.keys(workflow.on)).toEqual(['workflow_dispatch']);
    const text = await readFile(npmPublishPath, 'utf8');
    expect(text).toContain('environment: npm-production');
    expect(text).toContain('id-token: write');
    expect(text).toContain('working-directory: dist/npm-package');
    expect(shell).toContain('npm publish --provenance --access public');
    expect(shell).toContain('bun run publication:stage-npm');
    expect(shell).toContain('bun run publication:guard');
    await expectPinnedActions(npmPublishPath);
  });

  test('does not own a registry or runner for repositories that install DevKit', async () => {
    expect(await Bun.file(consumerRegistryPath).exists()).toBeFalse();
    expect(await Bun.file(consumerCanaryPath).exists()).toBeFalse();
  });
});

/*
 * A workflow step names a package script and adds its own arguments. `suite:verify` already ends
 * with `verify`, and a step that said `suite:verify verify <manifest>` ran `verify verify` and
 * failed on every correct suite.
 */
test('a workflow runs package scripts that exist, without repeating the subcommand they already carry', async () => {
  const scripts: Record<string, string> = JSON.parse(
    await readFile(path.resolve(import.meta.dir, '../package.json'), 'utf8'),
  ).scripts;
  const workflow = (
    await Promise.all(
      [ciPath, mirrorPath, npmPublishPath].map((file) => readFile(file, 'utf8')),
    )
  ).join('\n');
  const runs = [...workflow.matchAll(/\bbun run ([\w:.-]+)((?: [^\n]*)?)/g)];
  expect(runs.length).toBeGreaterThan(0);
  for (const [, name = '', rest = ''] of runs) {
    const script = scripts[name];
    expect(script, `${name} is a package script`).toBeDefined();
    const last = script?.trim().split(/\s+/).at(-1);
    const first = rest.trim().split(/\s+/)[0];
    expect(first === last && first !== undefined, `bun run ${name}${rest}`).toBeFalse();
  }
});
