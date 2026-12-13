import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

/**
 * Replace the runner a release retained with one an older DevKit built: it cannot read the records
 * a later DevKit left on the node, so it refuses the way such a runner refused on a node (a strict
 * schema meeting `launcherSha256`), and it leaves a mark that it was started. The checksum line is
 * rewritten, so the runner is intact as far as the node can tell: only its generation is older.
 * Returns the mark's path.
 */
export async function retainAnOlderRunner(
  runtimeRoot: string,
  sha: string,
): Promise<string> {
  const runnerRoot = path.join(runtimeRoot, 'state/runtime/runners', sha);
  const mark = path.join(runnerRoot, 'older-runner-started');
  const runner = [
    `await Bun.write(${JSON.stringify(mark)}, process.argv.slice(2).join(' '));`,
    `console.error(JSON.stringify({ code: 'unrecognized_keys', keys: ['launcherSha256'], path: ['processActivationIntent', 'previousBindings'] }));`,
    'process.exit(1);',
    '',
  ].join('\n');
  await writeFile(path.join(runnerRoot, 'release-runner.js'), runner);
  const digest = createHash('sha256').update(runner).digest('hex');
  const checksums = path.join(runnerRoot, 'checksums.sha256');
  const lines = (await readFile(checksums, 'utf8')).split('\n');
  const entry = lines.findIndex((line) => line.endsWith('  release-runner.js'));
  if (entry < 0) throw new Error(`${checksums} names no release-runner.js`);
  lines[entry] = `${digest}  release-runner.js`;
  await writeFile(checksums, lines.join('\n'));
  return mark;
}
