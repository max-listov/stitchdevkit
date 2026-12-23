import { describe, expect, test } from 'bun:test';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import {
  floatingActions,
  readWorkflow,
  shellOf,
  stepsOf,
  stringsIn,
} from './fixtures/workflow.ts';

const ciPath = path.resolve(import.meta.dir, '../.github/workflows/ci.yml');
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
  /*
   * A release is proved twice at once: the node's full gate and this clean runner. The lane holds
   * what the node cannot prove and nothing the node already does, so it is never the slower half.
   */
  test('the clean-runner lane runs by dispatch on the candidate, checks and installs the packed archive, and does not repeat the gates', async () => {
    const workflow = await readWorkflow(ciPath);

    /* The events it listens to, by name: manual dispatch only. */
    expect(Object.keys(workflow.on).sort()).toEqual(['workflow_dispatch']);
    const text = stringsIn(workflow);
    expect(text.filter((value) => value.includes('github.ref'))).toEqual([]);
    expect(text.filter((value) => value.includes('github.event_name'))).toEqual([]);
    const steps = stepsOf(workflow).map((step) => step.run ?? '');
    expect(steps.filter((run) => run.includes('bun run gates'))).toEqual([]);
    const shell = shellOf(workflow);
    for (const command of ['bun run check', 'bun run lint']) {
      expect(shell.match(new RegExp(`\\b${command}\\b`, 'g')) ?? []).toHaveLength(1);
    }
    const checkLintIndex = steps.findIndex(
      (run) => run.includes('bun run check') && run.includes('bun run lint'),
    );
    expect(checkLintIndex).toBeGreaterThanOrEqual(0);
    const checkLintStep = steps[checkLintIndex] ?? '';
    expect(checkLintStep).toContain('pid_check=$!');
    expect(checkLintStep).toContain('pid_lint=$!');
    expect(checkLintStep).toContain('wait "$pid_check" || status=$?');
    expect(checkLintStep).toContain('wait "$pid_lint" || status=$?');
    expect(checkLintStep).toContain('exit "$status"');
    const smokeIndex = steps.indexOf('bun run release:smoke');
    expect(steps.filter((run) => run === 'bun run release:smoke')).toHaveLength(1);
    expect(checkLintIndex).toBeLessThan(smokeIndex);
    /* A release whose installer breaks the contract never gets its evidence. */
    expect(steps.indexOf('bun run installer:prove')).toBeGreaterThan(smokeIndex);
    /* The switch is checked and cross-built through the repository's own pinned toolchain. */
    const switchSteps = steps.filter((run) => run.includes('traffic-switch'));
    expect(switchSteps).toHaveLength(1);
    expect(switchSteps[0]).toContain('bun run traffic-switch:check');
    expect(switchSteps[0]).toContain('bun scripts/traffic-switch.ts build');
    expect(switchSteps[0]).toContain('--arch amd64,arm64');
    expect(stepsOf(workflow).filter((step) => step.uses?.includes('setup-go'))).toEqual(
      [],
    );
    expect(steps.some((run) => /\bpm2\b/i.test(run))).toBe(false);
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

  /*
   * npm publishes the archive the release signed, not one the workflow packed: the two used to
   * differ byte for byte, so the signature covered a file no npm consumer installed. The run is
   * on the tag's own ref, which is what makes the provenance name the tag.
   */
  test('npm OIDC publication workflow is manual, pinned, runs on the tag and publishes the signed archive of the draft release', async () => {
    const workflow = await readWorkflow(npmPublishPath);
    const shell = shellOf(workflow);
    expect(Object.keys(workflow.on)).toEqual(['workflow_dispatch']);
    const text = await readFile(npmPublishPath, 'utf8');
    expect(text).toContain('environment: npm-production');
    expect(text).toContain('id-token: write');
    /* A draft is readable only with write access, and the job that has it runs no repository code. */
    expect(Object.keys(workflow.jobs)).toEqual(['release', 'publish']);
    const retrieving = stepsOf(workflow).filter((step) =>
      (step.run ?? '').includes('gh release download'),
    );
    expect(retrieving).toHaveLength(1);
    expect(shell).toContain('test "$GITHUB_REF" = "refs/tags/$TAG"');
    expect(shell).toContain(
      'gh release download "$TAG" --repo "$GITHUB_REPOSITORY" --dir release',
    );
    const steps = stepsOf(workflow).map((step) => step.run ?? '');
    const guard = steps.indexOf('bun run publication:guard-release');
    const publish = steps.findIndex((run) =>
      run.includes(
        'bun scripts/release/npm-publish.ts dist/public-release/release "$TAG"',
      ),
    );
    expect(guard).toBeGreaterThanOrEqual(0);
    expect(publish).toBeGreaterThan(guard);
    /* The publisher passes over a version already there; a bare `npm publish` fails on it. */
    expect(shell).not.toContain('npm publish');
    expect(shell).not.toContain('publication:stage-npm');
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
    await Promise.all([ciPath, npmPublishPath].map((file) => readFile(file, 'utf8')))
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
