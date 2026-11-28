import { afterAll, beforeAll, describe, expect } from 'bun:test';
import { readFile, readlink } from 'node:fs/promises';
import path from 'node:path';
import {
  missingFrom,
  needs,
  testRequiring,
} from '../../../../test/fixtures/native-required.ts';
import { requireProcess, runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import {
  createManagedRecipeHost,
  RECIPE_APPLICATION_ID,
  RecipePm2RowsSchema,
  recipeApplicationSource,
} from './fixtures/managed-recipe-host.ts';

/*
 * The recipe a consumer follows is a list of commands in one document. A list nobody runs drifts
 * from the code first, and a consumer runs it literally — so this test takes the commands from the
 * document, in the document's order, and runs each as a process: a consumer project with the packed
 * DevKit installed, a staged node, and a real PM2 in its own home. A command that leaves the
 * document, or that the runner stops serving, turns this red.
 */

const RECIPE = path.resolve(
  import.meta.dir,
  '../../../../docs/architecture/managed-deployment.md',
);

/** Every command line of the recipe section's shell blocks, in order. */
export function recipeCommands(markdown: string): string[] {
  const start = markdown.indexOf('## The recipe through the ordinary API');
  if (start < 0) throw new Error('the managed deployment document has no recipe section');
  const rest = markdown.slice(start + 1);
  const end = rest.search(/\n##+ /);
  const section = end < 0 ? rest : rest.slice(0, end);
  return [...section.matchAll(/```bash\n([\s\S]*?)```/g)].flatMap((block) =>
    (block[1] ?? '')
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line !== '' && !line.startsWith('#')),
  );
}

const nativeTest = testRequiring(
  missingFrom(
    needs.linux(),
    needs.root(),
    needs.systemd(),
    Bun.which('pm2') ? null : 'pm2 on PATH',
  ),
);
const tempRoot = temporaryRoots({ lifetime: 'file' });
let pm2Home = '';

beforeAll(async () => {
  pm2Home = await tempRoot('pm2-recipe-');
  /* A daemon's first start prints a banner where the first answer belongs; start it before the recipe. */
  if (Bun.which('pm2'))
    await runProcess(['pm2', 'ping'], process.cwd(), {
      environmentWith: { PM2_HOME: pm2Home },
      leaves: 'the PM2 daemon of this file, stopped by afterAll',
    });
});

afterAll(async () => {
  if (pm2Home && Bun.which('pm2'))
    await runProcess(['pm2', 'kill'], process.cwd(), {
      environmentWith: { PM2_HOME: pm2Home },
    });
});

describe('the managed deployment recipe', () => {
  nativeTest(
    'runs as written: explain, check, bundle, adopt, first-host, deploy, verify, rollback, status',
    async () => {
      const commands = recipeCommands(await readFile(RECIPE, 'utf8'));
      /* The document names these, in this order; one gone from it is a recipe nobody runs. */
      expect(commands).toEqual([
        'bun scripts/release/runner.ts explain',
        'bun scripts/release/runner.ts check',
        'bun scripts/release/runner.ts bundle',
        'bun scripts/release/runner.ts adopt',
        'bun scripts/release/runner.ts first-host',
        'bun scripts/release/runner.ts deploy',
        'bun scripts/release/runner.ts deploy verify',
        'bun scripts/release/runner.ts deploy --rollback <retained-sha>',
        'apps status <application-id>',
      ]);

      const host = await createManagedRecipeHost({ tempRoot, pm2Home });
      const run = async (line: string, values: Record<string, string> = {}) => {
        const words = line.split(' ').map((word) => values[word] ?? word);
        const [program, ...args] = words;
        const argv: [string, ...string[]] =
          program === 'apps' ? [host.apps, ...args] : [program ?? 'missing', ...args];
        const result = await runProcess(argv, host.projectRoot, {
          environmentWith: host.environment,
          timeoutMs: 600_000,
          maxOutputBytes: 16 * 1024 * 1024,
        });
        if (result.exitCode !== 0)
          throw new Error(
            `recipe command failed (${result.exitCode}): ${line}\n${result.stdout}\n${result.stderr}`,
          );
        return `${result.stdout}\n${result.stderr}`;
      };
      const command = (prefix: string) => {
        const found = commands.find((line) => line === prefix);
        if (!found) throw new Error(`the recipe has no ${prefix}`);
        return found;
      };
      const serving = async () =>
        path.basename(await readlink(path.join(host.runtimeRoot, 'current')));
      const pm2Rows = async () =>
        RecipePm2RowsSchema.parse(
          JSON.parse(
            await requireProcess(['pm2', 'jlist'], host.root, {
              environmentWith: { PM2_HOME: pm2Home },
            }),
          ),
        );
      const online = async (sha: string) => {
        const rows = (await pm2Rows()).filter(
          (row) => row.name === RECIPE_APPLICATION_ID,
        );
        expect(rows).toHaveLength(1);
        expect(rows[0]?.pm2_env.status).toBe('online');
        expect(rows[0]?.pm2_env.pm_cwd).toBe(
          path.join(host.runtimeRoot, 'releases', sha),
        );
        return rows[0]?.pid;
      };

      /* 1–2: the declaration as resolved, and the check, each saying what this node can execute. */
      const explained = await run(command('bun scripts/release/runner.ts explain'));
      expect(explained).toContain('"executionCapability"');
      expect(explained).toContain('"nodeBuildPolicy": "declared"');
      expect(await run(command('bun scripts/release/runner.ts check'))).toContain(
        '"executionCapability"',
      );
      /* 3–5: the runner bundle, the adoption check and the node's readiness. */
      await run(command('bun scripts/release/runner.ts bundle'));
      expect(
        await Bun.file(
          path.join(host.projectRoot, '.release-artifacts/release-runner.js'),
        ).exists(),
      ).toBe(true);
      expect(await run(command('bun scripts/release/runner.ts adopt'))).toContain(
        '"schema":"managed-application-runtime-check/v1"',
      );
      /* The check writes nothing into the tree, so no file of the declaration is committed. */
      const first = await host.headOfCleanTree();
      expect(
        await Bun.file(
          path.join(host.projectRoot, '.devkit/managed-application-runtime.json'),
        ).exists(),
      ).toBe(false);
      expect(await run(command('bun scripts/release/runner.ts first-host'))).toContain(
        '"status":"ready"',
      );

      /* 6: the first release, the same revision again (nothing restarts), then a new revision. */
      const deploy = command('bun scripts/release/runner.ts deploy');
      await run(deploy);
      expect(await serving()).toBe(first);
      const firstPid = await online(first);
      await run(deploy);
      expect(await serving()).toBe(first);
      expect(await online(first)).toBe(firstPid);
      const second = await host.commit(
        recipeApplicationSource('second'),
        'second release',
      );
      await run(deploy);
      expect(await serving()).toBe(second);
      await online(second);

      /* 7: verify proves the release that serves and records it. */
      expect(await run(command('bun scripts/release/runner.ts deploy verify'))).toContain(
        `"status":"verified","sha":"${second}"`,
      );

      /* 8: the retained first release comes back by its SHA. */
      await run(
        command('bun scripts/release/runner.ts deploy --rollback <retained-sha>'),
        {
          '<retained-sha>': first,
        },
      );
      expect(await serving()).toBe(first);
      await online(first);

      /* 9: what runs now, in one call on the node. */
      const status = await run(command('apps status <application-id>'), {
        '<application-id>': RECIPE_APPLICATION_ID,
      });
      expect(status).toContain('running');
      expect(status).toMatch(new RegExp(`Release\\s+${first.slice(0, 10)}`));
    },
    900_000,
  );

  /*
   * An application split into an API and a web front, each its own systemd unit with its own port
   * name and readiness. Its component used to own the first role's process alone, so the deploy
   * config every command builds refused the second (`Component graph does not own project
   * process`): the declaration was accepted and nothing after `adopt` ran. These are the recipe's
   * commands that read the declaration without a node to release to.
   */
  nativeTest(
    'reads an application with two HTTP roles under systemd: explain, check, bundle, adopt',
    async () => {
      const commands = recipeCommands(await readFile(RECIPE, 'utf8'));
      const host = await createManagedRecipeHost({
        tempRoot,
        pm2Home,
        application: 'systemd-two-http-roles',
      });
      const run = async (line: string) => {
        if (!commands.includes(line)) throw new Error(`the recipe has no ${line}`);
        const [program = 'missing', ...args] = line.split(' ');
        const result = await runProcess([program, ...args], host.projectRoot, {
          environmentWith: host.environment,
          timeoutMs: 600_000,
          maxOutputBytes: 16 * 1024 * 1024,
        });
        if (result.exitCode !== 0)
          throw new Error(
            `recipe command failed (${result.exitCode}): ${line}\n${result.stdout}\n${result.stderr}`,
          );
        return `${result.stdout}\n${result.stderr}`;
      };

      const explained = await run('bun scripts/release/runner.ts explain');
      expect(explained).toContain('"executionCapability"');
      expect(explained).toContain('"recipe-worker-api"');
      expect(explained).toContain('"recipe-worker-web"');
      expect(await run('bun scripts/release/runner.ts check')).toContain(
        '"executionCapability"',
      );
      await run('bun scripts/release/runner.ts bundle');
      expect(
        await Bun.file(
          path.join(host.projectRoot, '.release-artifacts/release-runner.js'),
        ).exists(),
      ).toBe(true);
      expect(await run('bun scripts/release/runner.ts adopt')).toContain(
        '"runtimeMode":"systemd"',
      );
    },
    900_000,
  );
});
