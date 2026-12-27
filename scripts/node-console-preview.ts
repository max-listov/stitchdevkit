import { lstat, mkdir, readFile, rename, rm, symlink } from 'node:fs/promises';
import path from 'node:path';
import { defineCliCommand } from 'stitchkit/cli';
import { z } from 'zod';
import { runTerminalCli } from '../packages/sdk/release/src/terminal/terminal-cli.ts';
import { commandText, runFiniteCommand } from '../packages/sdk/src/command.ts';
import { writeFileExactMode } from '../packages/sdk/src/exact-mode-file.ts';
import { isMissing } from '../packages/sdk/src/fs-presence.ts';
import { shellQuote } from '../packages/sdk/src/shell-quote.ts';

const sourceRoot = path.resolve(import.meta.dirname, '..');
const marker = '# StitchDevKit owned DEV preview';
const absolute = z.string().refine(path.isAbsolute);

async function assertOwnedLauncher(file: string): Promise<void> {
  const entry = await lstat(file).catch((error: unknown) => {
    if (isMissing(error)) return null;
    throw error;
  });
  if (entry && (!entry.isFile() || !(await readFile(file, 'utf8')).includes(marker)))
    throw new Error(`preview refuses to overwrite an unrelated command: ${file}`);
}

/** Build a separate preview; the installed node generation and its services remain owned by installer. */
async function buildPreview(input: { output: string; bin: string }) {
  const output = path.resolve(input.output);
  const bin = path.resolve(input.bin);
  const launchers = ['apps', 'devkit'];
  for (const command of launchers)
    await assertOwnedLauncher(path.join(bin, `${command}-dev`));
  await mkdir(output, { recursive: true });
  await mkdir(bin, { recursive: true });
  const candidate = path.join(output, `candidate-${crypto.randomUUID()}`);
  await mkdir(candidate);
  let published = false;
  try {
    const compiled = await runFiniteCommand({
      /* The product's own compiler: on a Mac it embeds the Darwin addon a plain compile leaves out. */
      argv: [
        process.execPath,
        'packages/sdk/release/src/node/commands/multicall-compile.ts',
        'packages/sdk/release/src/node/commands/multicall-cli.ts',
        path.join(candidate, 'stitchdevkit-node'),
      ],
      cwd: sourceRoot,
      /* The preview is built from the review tree alone: nothing of the caller's environment reaches the compiler. */
      environment: { declared: {} },
      descendants: 'terminate-after-leader',
      output: { capture: { maxBytes: 65_536 } },
      timeoutMs: 180_000,
    });
    if (compiled.exitCode !== 0)
      throw new Error(
        `preview compilation failed: ${commandText(compiled, 'stderr', { trim: false, invalid: 'replace' })}`,
      );
    for (const command of launchers) {
      await symlink('stitchdevkit-node', path.join(candidate, command));
      const help = await runFiniteCommand({
        argv: [path.join(candidate, command), '--help'],
        environment: { declared: {} },
        descendants: 'terminate-after-leader',
        output: { capture: { maxBytes: 65_536 } },
        timeoutMs: 10_000,
      });
      if (help.exitCode !== 0 || help.stdout.byteLength === 0)
        throw new Error(`preview ${command} help failed`);
    }
    const next = path.join(output, `current-${crypto.randomUUID()}`);
    await symlink(candidate, next);
    await rename(next, path.join(output, 'current'));
    published = true;
    for (const command of launchers) {
      const launcher = path.join(bin, `${command}-dev`);
      const nextLauncher = `${launcher}.next-${crypto.randomUUID()}`;
      await writeFileExactMode(
        nextLauncher,
        `#!/bin/sh\n${marker}\nprintf '%s\\n' 'DEV preview · unpublished review tree' >&2\nexec ${shellQuote(path.join(output, 'current', command))} "$@"\n`,
        { mode: 0o755 },
      );
      await rename(nextLauncher, launcher);
    }
    return {
      output,
      commands: launchers.map((command) => path.join(bin, `${command}-dev`)),
      executableSha256: new Bun.CryptoHasher('sha256')
        .update(await Bun.file(path.join(candidate, 'stitchdevkit-node')).arrayBuffer())
        .digest('hex'),
    };
  } finally {
    if (!published) await rm(candidate, { recursive: true, force: true });
  }
}

await runTerminalCli({
  name: 'node-console-preview',
  version: '1',
  defaultCommand: 'build',
  argv: Bun.argv.slice(2),
  commands: [
    defineCliCommand({
      name: 'build',
      description:
        'Build an isolated apps-dev and devkit dev preview without installing node services.',
      input: z.strictObject({ output: absolute, bin: absolute }),
      output: z.strictObject({
        output: absolute,
        commands: z.array(absolute),
        executableSha256: z.string(),
      }),
      handler: ({ input }) => buildPreview(input),
      present: ({ result, options }) =>
        options.json
          ? `${JSON.stringify(result)}\n`
          : `DEV preview ready\n${result.commands.join('\n')}\nSHA256 ${result.executableSha256}\n`,
    }),
  ],
});
