import { afterAll, beforeAll, describe, expect } from 'bun:test';
import { readFile, readlink, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import {
  missingFrom,
  needs,
  testRequiring,
} from '../../../../test/fixtures/native-required.ts';
import { requireProcess, runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import {
  commitLayout,
  moveToDeclarationLayout,
  recipeHostLayout,
} from './fixtures/managed-recipe-declaration.ts';
import {
  createManagedRecipeHost,
  type ManagedRecipeHost,
  RECIPE_APPLICATION_ID,
  RecipePm2RowsSchema,
} from './fixtures/managed-recipe-host.ts';

/*
 * The second recipe of `docs/architecture/managed-deployment.md`, run as written on the recipe's
 * project: released once with its own runner file, moved in one commit to nothing but its
 * declaration, released through `devkit-release`, and rolled back across the move to the release
 * whose runner was a file. Before the move is right, a deploy whose identity leaves the root lock out
 * is refused before the gates, and a check run again in the node's place answers with the check's
 * own verdict, red and green.
 */

const RECIPE = path.resolve(
  import.meta.dir,
  '../../../../docs/architecture/managed-deployment.md',
);

/** Every command line of the second recipe's shell blocks, in order. */
function declarationRecipeCommands(markdown: string): string[] {
  const start = markdown.indexOf('## The recipe through the declaration alone');
  if (start < 0)
    throw new Error('the managed deployment document has no declaration recipe');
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

/** The part of the node's rehearsal receipt that says what the release was built from. */
const RehearsalIdentitySchema = z.object({
  runnerSha256: z.string().regex(/^[0-9a-f]{64}$/u),
  identityFiles: z.record(z.string(), z.unknown()),
});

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
  pm2Home = await tempRoot('pm2-declaration-');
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

function recipeRunner(host: ManagedRecipeHost) {
  return async (line: string, values: Record<string, string> = {}) => {
    const [program = 'missing', ...args] = line
      .split(' ')
      .map((word) => values[word] ?? word);
    const result = await runProcess([program, ...args], host.projectRoot, {
      environmentWith: host.environment,
      timeoutMs: 600_000,
      maxOutputBytes: 16 * 1024 * 1024,
    });
    return { ...result, output: `${result.stdout}\n${result.stderr}` };
  };
}

describe('a project that moves to its declaration alone', () => {
  nativeTest(
    'releases through devkit-release, refuses an unbound lock before the gates, checks in the node place, and rolls back to its runner file',
    async () => {
      const commands = declarationRecipeCommands(await readFile(RECIPE, 'utf8'));
      expect(commands).toEqual([
        'bun devkit-release explain',
        'bun devkit-release check',
        'bun devkit-release deploy',
        'bun devkit-release deploy --rollback <retained-sha>',
      ]);
      const recipe = (line: string) => {
        if (!commands.includes(line)) throw new Error(`the recipe has no ${line}`);
        return line;
      };
      const host = await createManagedRecipeHost({ tempRoot, pm2Home });
      const run = recipeRunner(host);
      const succeed = async (line: string, values: Record<string, string> = {}) => {
        const result = await run(line, values);
        if (result.exitCode !== 0)
          throw new Error(`failed (${result.exitCode}): ${line}\n${result.output}`);
        return result.output;
      };
      const serving = async () =>
        path.basename(await readlink(path.join(host.runtimeRoot, 'current')));
      const online = async (sha: string) => {
        const rows = RecipePm2RowsSchema.parse(
          JSON.parse(
            await requireProcess(['pm2', 'jlist'], host.root, {
              environmentWith: { PM2_HOME: pm2Home },
            }),
          ),
        ).filter((row) => row.name === RECIPE_APPLICATION_ID);
        expect(rows).toHaveLength(1);
        expect(rows[0]?.pm2_env.status).toBe('online');
        expect(rows[0]?.pm2_env.pm_cwd).toBe(
          path.join(host.runtimeRoot, 'releases', sha),
        );
      };
      const rehearsal = async (sha: string) => {
        const found = await Array.fromAsync(
          new Bun.Glob(`**/rehearsals/${sha}.json`).scan({
            cwd: host.runtimeRoot,
            absolute: true,
          }),
        );
        expect(found.length).toBeGreaterThan(0);
        return RehearsalIdentitySchema.parse(
          JSON.parse(await readFile(found[0] ?? '-', 'utf8')),
        );
      };

      /* N: the project released with its own runner file. */
      await succeed('bun scripts/release/runner.ts first-host');
      const first = await host.headOfCleanTree();
      await succeed('bun scripts/release/runner.ts deploy');
      expect(await serving()).toBe(first);
      await online(first);
      const before = await rehearsal(first);
      expect(Object.keys(before.identityFiles).sort()).toEqual([
        'bun.lock',
        'scripts/release/bun.lock',
      ]);

      /* The move with an identity that leaves the root lock out: refused before the gates, nothing changes. */
      await moveToDeclarationLayout(host, {
        identityFiles: ['.devkit/dependencies.json'],
      });
      await commitLayout(host, 'the declaration alone, the root lock unbound');
      const unbound = await run(recipe('bun devkit-release deploy'));
      expect(unbound.exitCode).not.toBe(0);
      expect(unbound.output).toContain(
        'release-runner-lock-unbound: the release runner takes stitchdevkit from ./node_modules, installed by bun.lock',
      );
      expect(unbound.output).not.toContain('gates-running');
      expect(await serving()).toBe(first);

      /*
       * The check, run again by devkit-release inside the node's place: a red check answers non-zero
       * with its own failure, and the same check green answers zero. A re-run of a runner path that is
       * not on disk would answer non-zero for both.
       */
      const { nodeRoot } = await recipeHostLayout(host);
      const policy = path.join(nodeRoot, 'etc/stitchdevkit/run-queue-policy.json');
      await writeFile(
        policy,
        JSON.stringify({ schema: 'node-run-queue/v1', concurrentRuns: 1 }),
      );
      const declaration = path.join(host.projectRoot, 'scripts/release/declaration.ts');
      await writeFile(
        declaration,
        (await readFile(declaration, 'utf8')).replace(
          'candidate: { identityFiles: [".devkit/dependencies.json"] },',
          'candidate: { identityFiles: ["bun.lock"] },',
        ),
      );
      const manifestFile = path.join(host.projectRoot, 'package.json');
      const manifest = JSON.parse(await readFile(manifestFile, 'utf8'));
      const red = 'echo recipe-red-check >&2; exit 7';
      await writeFile(
        manifestFile,
        `${JSON.stringify({ ...manifest, scripts: { ...manifest.scripts, check: red } }, null, 2)}\n`,
      );
      await commitLayout(host, 'the root lock bound, a red check');
      const redCheck = await run(recipe('bun devkit-release check'));
      expect(redCheck.exitCode).not.toBe(0);
      /* Granted a place by the node's queue, and run again inside it, where the check failed. */
      expect(redCheck.output).toContain('→ run queue: ');
      expect(redCheck.output).toContain('recipe-red-check');
      await writeFile(manifestFile, `${JSON.stringify(manifest, null, 2)}\n`);
      const second = await commitLayout(host, 'the check green');
      const greenCheck = await succeed(recipe('bun devkit-release check'));
      expect(greenCheck).toContain('→ run queue: ');
      expect(greenCheck).toContain('"executionCapability"');
      await rm(policy);

      /* N+1: released from the declaration alone. */
      expect(await succeed(recipe('bun devkit-release explain'))).toContain(
        '"executionCapability"',
      );
      await succeed(recipe('bun devkit-release deploy'));
      expect(await serving()).toBe(second);
      await online(second);
      const after = await rehearsal(second);
      expect(Object.keys(after.identityFiles)).toEqual(['bun.lock']);
      expect(after.runnerSha256).not.toBe(before.runnerSha256);

      /* Back to N, whose runner was a file of the project. */
      await succeed(recipe('bun devkit-release deploy --rollback <retained-sha>'), {
        '<retained-sha>': first,
      });
      expect(await serving()).toBe(first);
      await online(first);
    },
    1_500_000,
  );
});
