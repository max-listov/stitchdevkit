import { describe, expect, test } from 'bun:test';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';

/*
 * The consumer template is copied into every consumer and followed literally. It once told a
 * consumer to pass the standalone updater's `--origin`, `--trust-key`, `--tag` and `--digest` to
 * `devkit:update`, whose command accepts none of them — the first line a consumer typed was
 * refused. So the flags it documents are handed to the real command's own argument parsing here.
 */

const TEMPLATE = path.resolve(import.meta.dir, '../templates/consumer/README.md');
const DEVKIT_CLI = path.resolve(import.meta.dir, '../src/devkit-cli.ts');
const tempRoot = temporaryRoots();

/** Every flag list the template appends to `devkit consumer-update .`. */
export function documentedUpdateFlags(markdown: string): string[][] {
  return [...markdown.matchAll(/```bash\n([\s\S]*?)```/g)].flatMap((block) =>
    (block[1] ?? '')
      .replace(/\\\n\s*/g, ' ')
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.startsWith('devkit consumer-update . '))
      .map((line) => line.slice('devkit consumer-update . '.length).split(/\s+/)),
  );
}

async function parsed(flags: string[]): Promise<string> {
  const root = await tempRoot('template-update-flags-');
  const result = await runProcess(
    ['bun', DEVKIT_CLI, 'consumer-update', root, ...flags],
    root,
    { timeoutMs: 60_000 },
  );
  return `${result.stdout}\n${result.stderr}`;
}

describe('the consumer template', () => {
  test('passes `devkit consumer-update` only flags its command parses', async () => {
    const lists = documentedUpdateFlags(await readFile(TEMPLATE, 'utf8'));
    expect(lists.length).toBeGreaterThan(0);
    for (const flags of lists)
      expect(await parsed(flags)).not.toContain('Unknown option');
  });

  test('the check can tell: the flags it once documented are refused by name', async () => {
    expect(
      await parsed([
        '--origin',
        '/srv/origin',
        '--trust-key',
        '/etc/key.pem',
        '--tag',
        'v1.2.3',
      ]),
    ).toContain('Unknown option "--origin"');
  });
});
