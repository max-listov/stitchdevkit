import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import {
  ambientEnvironmentWithoutInspector,
  commandText,
  requireExitZero,
  runFiniteCommand,
} from '../packages/sdk/src/command.ts';
import { withCompilerSlot } from '../packages/sdk/src/compiler-admission.ts';
import { compilerThreadArguments } from '../packages/sdk/src/compiler-threads.ts';
import { settleTogether } from '../packages/sdk/src/settle-together.ts';

/**
 * The compiler and declarations a packaged consumer typechecks with. Pinned: `bun-types` asks for
 * `@types/node: *`, and DefinitelyTyped's `latest` tag points at an older line than bun's own
 * declarations are written against, so an unpinned consumer install typechecks bun's types red.
 * Bump it deliberately.
 */
export const PACKAGED_CONSUMER_TYPESCRIPT: Readonly<Record<string, string>> = {
  typescript: '7.1.2',
  '@types/bun': '1.5.0',
  '@types/node': '26.6.5',
};

/** One `tsc` run over the packaged consumer: it prints diagnostics only. */
const TYPECHECK_TIMEOUT_MS = 5 * 60_000;
const TYPECHECK_OUTPUT_MAX_BYTES = 4 * 1024 * 1024;

const ExportTargetSchema = z.union([
  z.string(),
  z.object({ types: z.string().optional(), default: z.string() }),
]);
const InstalledManifestSchema = z.object({
  name: z.literal('stitchdevkit'),
  exports: z.record(z.string(), ExportTargetSchema),
});

/** The deliberate type error the consumer must be refused: it is the only diagnostic a pass carries. */
const CONTROL = /public-type-error\.ts\(1,7\): error TS2322:/u;

/**
 * What one compiler run over the exports and the control says about the declarations.
 *
 * Both halves come from the one run: any diagnostic other than the control means an export does not
 * compile, and the absence of the control (or an exit other than "diagnostics present") means the
 * strictness the proof rests on was not in force.
 */
export function judgePublicTypecheck(input: {
  label: string;
  exitCode: number | null;
  diagnostics: string;
  stderr: string;
}): string[] {
  const errors = input.diagnostics
    .split('\n')
    .filter((line) => /: error TS\d+:/u.test(line));
  const unexpected = errors.filter((line) => !CONTROL.test(line));
  const failures: string[] = [];
  if (unexpected.length !== 0)
    failures.push(`${input.label}: ${unexpected.join('\n')}\n${input.stderr}`);
  if (
    (input.exitCode !== 1 && input.exitCode !== 2) ||
    errors.length === unexpected.length
  )
    failures.push(
      `${input.label}: strict negative control failed (${input.exitCode}): ${input.diagnostics}`,
    );
  return failures;
}

/** Strict declarations for all code exports, in both resolution modes and ambient environments. */
export async function typecheckPackagedConsumer(root: string): Promise<void> {
  const manifest = InstalledManifestSchema.parse(
    JSON.parse(
      await readFile(path.join(root, 'node_modules/stitchdevkit/package.json'), 'utf8'),
    ),
  );
  const specifiers = Object.entries(manifest.exports)
    .filter(([, target]) =>
      /\.[cm]?[jt]s$/u.test(typeof target === 'string' ? target : target.default),
    )
    .map(([key]) => `stitchdevkit${key === '.' ? '' : key.slice(1)}`)
    .sort();
  for (const main of [
    'stitchdevkit',
    'stitchdevkit/release',
    'stitchdevkit/runtime',
    'stitchdevkit/quality',
  ])
    if (!specifiers.includes(main))
      throw new Error(`Public declaration matrix omitted ${main}`);
  /* A floor against a manifest read short: the task-oriented public surface carries ~26 code exports. */
  if (specifiers.length < 20)
    throw new Error(
      `Public declaration matrix found only ${specifiers.length} code exports`,
    );
  await writeFile(
    path.join(root, 'public-import.ts'),
    specifiers
      .map(
        (specifier, index) =>
          `import * as entry${index} from ${JSON.stringify(specifier)};\nvoid entry${index};`,
      )
      .join('\n'),
  );
  const failures: string[] = [];
  await writeFile(
    path.join(root, 'public-type-error.ts'),
    "const rejected: number = 'deliberate public type error';\n",
  );
  const configs: { readonly lib: string[]; readonly resolution: string }[] = [];
  for (const lib of [['ES2023', 'DOM'], ['ES2023']])
    for (const resolution of ['bundler', 'NodeNext']) configs.push({ lib, resolution });

  const perConfigFailures = await settleTogether(
    configs.map(async ({ lib, resolution }) => {
      const domLabel = lib.includes('DOM') ? 'DOM' : 'noDOM';
      const label = `${resolution}/${domLabel}`;
      const configName = `tsconfig.public.${resolution}-${domLabel}.json`;
      await writeFile(
        path.join(root, configName),
        JSON.stringify({
          compilerOptions: {
            target: 'ES2023',
            module: resolution === 'NodeNext' ? 'NodeNext' : 'ESNext',
            lib,
            moduleResolution: resolution,
            types: ['bun'],
            strict: true,
            skipLibCheck: false,
            esModuleInterop: true,
            resolveJsonModule: true,
            noEmit: true,
          },
          include: ['public-import.ts', 'runtime-owner-smoke.ts', 'public-type-error.ts'],
        }),
      );
      // One run proves both halves: everything the package exports compiles, and the strict
      // negative control beside it still fails. A second run per configuration only repeated the load.
      const outcome = await withCompilerSlot(() =>
        runFiniteCommand({
          argv: [
            process.execPath,
            path.join(root, 'node_modules/typescript/bin/tsc'),
            '-p',
            configName,
            '--pretty',
            'false',
            ...compilerThreadArguments(),
          ],
          cwd: root,
          environment: ambientEnvironmentWithoutInspector(),
          descendants: 'terminate-after-leader',
          output: { capture: { maxBytes: TYPECHECK_OUTPUT_MAX_BYTES } },
          timeoutMs: TYPECHECK_TIMEOUT_MS,
        }),
      );
      if (outcome.exitCode === null)
        requireExitZero(outcome, `Public declarations ${label}`);
      return judgePublicTypecheck({
        label,
        exitCode: outcome.exitCode,
        diagnostics: commandText(outcome, 'stdout', { trim: true }),
        stderr: commandText(outcome, 'stderr', { trim: true }),
      });
    }),
  );
  for (const list of perConfigFailures) failures.push(...list);
  if (failures.length !== 0)
    throw new Error(
      `Public declarations failed over ${specifiers.length} code exports:\n${failures.join('\n')}`,
    );
}
