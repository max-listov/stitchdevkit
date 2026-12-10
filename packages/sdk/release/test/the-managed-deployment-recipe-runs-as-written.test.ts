import { describe, expect } from 'bun:test';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import {
  missingFrom,
  needs,
  testRequiring,
} from '../../../../test/fixtures/native-required.ts';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { createManagedRecipeHost } from './fixtures/managed-recipe-host.ts';

/*
 * The recipe a consumer follows is a list of commands in one document. A list nobody runs drifts
 * from the code first, and a consumer runs it literally — so this test reads the commands from the
 * document and runs them against a consumer project with the packed DevKit installed and a staged
 * systemd node. A command that leaves the document, or that the runner stops serving, turns this red.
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
  missingFrom(needs.linux(), needs.root(), needs.systemd()),
);
const tempRoot = temporaryRoots({ lifetime: 'file' });

describe('the managed deployment recipe', () => {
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
      /* The document names these, in this order; one gone from it is a recipe nobody runs. */
      expect(commands).toEqual([
        'bun scripts/release/runner.ts explain',
        'bun scripts/release/runner.ts check',
        'bun scripts/release/runner.ts bind production --node <ssh-alias>',
        'bun scripts/release/runner.ts bundle',
        'bun scripts/release/runner.ts adopt',
        'bun scripts/release/runner.ts first-host',
        'bun scripts/release/runner.ts deploy',
        'bun scripts/release/runner.ts deploy verify',
        'bun scripts/release/runner.ts deploy --rollback <retained-sha>',
        'apps status <application-id>',
      ]);
      const host = await createManagedRecipeHost({
        tempRoot,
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
