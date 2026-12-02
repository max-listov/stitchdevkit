import { expect, test } from 'bun:test';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';

/*
 * Trusted npm publication refuses any ambient token (`oidc-context-invalid`), and the workflow that
 * runs it is read on the tag's own ref: a step that hands the job a token is found only after the
 * tag is pushed, when the version can no longer be published. `actions/setup-node` with a
 * `registry-url` exports a placeholder NODE_AUTH_TOKEN, which is what stopped 0.298.0 at npm.
 */

const StepSchema = z.looseObject({
  uses: z.string().optional(),
  with: z.record(z.string(), z.unknown()).optional(),
  env: z.record(z.string(), z.unknown()).optional(),
});
const WorkflowSchema = z.looseObject({
  env: z.record(z.string(), z.unknown()).optional(),
  jobs: z.record(
    z.string(),
    z.looseObject({
      env: z.record(z.string(), z.unknown()).optional(),
      steps: z.array(StepSchema),
    }),
  ),
});

const TOKEN_VARIABLES = ['NODE_AUTH_TOKEN', 'NPM_TOKEN'];

test('the npm publication job is handed no token, by setup-node or by an env', async () => {
  const workflow = WorkflowSchema.parse(
    Bun.YAML.parse(
      await readFile(
        path.join(import.meta.dir, '../.github/workflows/npm-publish.yml'),
        'utf8',
      ),
    ),
  );
  const publish = workflow.jobs.publish;
  expect(publish).toBeDefined();
  if (!publish) return;
  const setupNode = publish.steps.filter((step) =>
    step.uses?.startsWith('actions/setup-node@'),
  );
  expect(setupNode).toHaveLength(1);
  expect(setupNode[0]?.with).not.toHaveProperty('registry-url');
  const environments = [
    workflow.env,
    publish.env,
    ...publish.steps.map((step) => step.env),
  ].filter((env) => env !== undefined);
  for (const env of environments)
    for (const name of TOKEN_VARIABLES) expect(env).not.toHaveProperty(name);
});
