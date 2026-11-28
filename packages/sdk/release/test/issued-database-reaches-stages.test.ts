import { describe, expect, test } from 'bun:test';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { runStageCommand, STAGE_COMMAND_CEILING_MS } from '../src/engine/command.ts';
import { createReleaseFixture } from './project-fixture.ts';

/**
 * A runtime stage gives its command the issued database — every one of them, with the private file
 * beside it, is proven in `runtime-environment-reaches-commands.test.ts`. This is the precedence
 * that rests on: a stage that supplies nothing does not leave a variable unset, its command inherits
 * the node's environment, so what a stage supplies must win over what the node already holds.
 */
describe('the database the node issued is the database every stage sees', () => {
  test('what a stage supplies wins over what the node already had', async () => {
    const ambient = Bun.env.HOME;
    expect(ambient).toBeTruthy();
    const fixture = await createReleaseFixture();
    const seen = path.join(fixture.root, 'home-seen');

    await runStageCommand({
      command: 'bun',
      args: [
        '-e',
        `await Bun.write(${JSON.stringify(seen)}, process.env.HOME ?? 'none')`,
      ],
      cwd: fixture.root,
      env: { HOME: '/supplied-by-the-stage' },
      descendants: 'terminate-after-leader',
      output: 'operator',
      timeoutMs: STAGE_COMMAND_CEILING_MS,
    });

    expect(await readFile(seen, 'utf8')).toBe('/supplied-by-the-stage');
    expect(await readFile(seen, 'utf8')).not.toBe(ambient);
  }, 120_000);
});
