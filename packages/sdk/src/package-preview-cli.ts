#!/usr/bin/env -S bun --no-env-file
import { z } from 'zod';
import { inspectPackagePreviews } from './package-preview.ts';
import { previewPackage } from './package-preview-add.ts';
import { PackagePreviewReceiptSchema } from './package-preview-contract.ts';
import { retirePackagePreview } from './package-preview-retire.ts';
import type { PreviewedRules } from './package-preview-rules.ts';
import type { StepOutputObserver } from './step-output.ts';

const USAGE = [
  'Usage: devkit preview [project-root] [--json]',
  '       devkit preview add <package-dir | archive.tgz> [project-root] [--sha256 <hex>] [--confirm]',
  '       devkit preview retire <name> [--version <version>] [project-root] [--confirm]',
  '',
  'Every family package (including stitchdevkit) reaches a consumer from its working tree in one',
  'form: a tarball at vendor/<slug>/<slug>-preview-<12hex>.tgz, every declaring manifest pointed at',
  'it, overrides.<name> keeping a single copy across every install root, and a receipt at',
  '.devkit/previews/<slug>.json. Pass <devkit-checkout>/packages/sdk when packing stitchdevkit from',
  'its source tree, or a .tgz archive with --sha256 when installing an archive handed over by its',
  'owner. Repeating add replaces the archive in place.',
  '',
  'Leave the archive uncommitted in vendor/ for a local trial; commit vendor/ and .devkit/previews/',
  'with the manifests and lockfiles only when releasing on an unpublished version. Run retire to',
  'return to npm (to --version, or to the specs the manifests held before the preview); the archive',
  'and receipt are removed only after installation succeeds. Without --confirm each command reports',
  'what it would do.',
  '',
  'With another stitchdevkit the linter rules a project keeps are written again by the installed',
  'command (devkit quality plugins). When it refuses, the package stays and the exit code is 1.',
].join('\n');

export const DevkitPreviewOutputSchema = z.strictObject({
  schema: z.literal('devkit-preview/v3'),
  previews: z.array(
    z.union([
      z.strictObject({
        status: z.literal('intact'),
        receipt: PackagePreviewReceiptSchema,
      }),
      z.strictObject({
        status: z.literal('invalid'),
        name: z.string().min(1),
        reason: z.string().min(1),
      }),
    ]),
  ),
});

function takeFlag(args: string[], flag: string): boolean {
  const index = args.indexOf(flag);
  if (index < 0) return false;
  args.splice(index, 1);
  return true;
}

function takeValue(args: string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  if (index < 0) return undefined;
  const value = args[index + 1];
  if (value === undefined || value.startsWith('--'))
    throw new Error(`${flag} needs a value\n${USAGE}`);
  args.splice(index, 2);
  return value;
}

function saySkipped(
  skipped: readonly string[],
  name: string,
  stdout: (line: string) => void,
): void {
  for (const file of skipped)
    stdout(
      `· skipped ${file}: it declares ${name}, and nothing installs it (no workspace member, and no bun.lock beside it or a folder of fixtures)`,
    );
}

/** Say what became of the project's linter rules; the answer is the exit code they leave. */
function sayRules(rules: PreviewedRules | null, stdout: (line: string) => void): number {
  if (rules === null) return 0;
  if (rules.status === 'failed') {
    stdout(
      `✗ the linter rules in ${rules.directory} are still those of the version before, so the policy is not active: ${rules.reason}\n  Fix that, then run: devkit quality plugins`,
    );
    return 1;
  }
  stdout(
    rules.files.length === 0
      ? `✓ the linter rules in ${rules.directory} are those of this version`
      : `✓ linter rules written again: ${rules.files.join(', ')}`,
  );
  return 0;
}

export interface ParsedPackagePreviewArgs {
  readonly help: boolean;
  readonly confirm: boolean;
  readonly json: boolean;
  readonly version?: string;
  readonly sha256?: string;
  readonly positionals: readonly string[];
}

/** Parse `devkit preview` flags and positionals once, shared by execution and step reporting. */
export function parsePackagePreviewArgs(
  argv: readonly string[],
): ParsedPackagePreviewArgs {
  const args = [...argv];
  if (takeFlag(args, '--help') || takeFlag(args, '-h')) {
    return { help: true, confirm: false, json: false, positionals: [] };
  }
  const confirm = takeFlag(args, '--confirm');
  const json = takeFlag(args, '--json');
  const version = takeValue(args, '--version');
  const sha256 = takeValue(args, '--sha256');
  return {
    help: false,
    confirm,
    json,
    ...(version === undefined ? {} : { version }),
    ...(sha256 === undefined ? {} : { sha256 }),
    positionals: args,
  };
}

/** Run `devkit preview`; exit 0 unless a held preview is not intact or the linter rules stayed behind. */
export async function runPackagePreviewCli(
  argv: readonly string[],
  output: {
    stdout?: (line: string) => void;
    onStepOutput?: StepOutputObserver;
  } = {},
): Promise<number> {
  const stdout = output.stdout ?? ((line: string) => console.log(line));
  const parsed = parsePackagePreviewArgs(argv);
  if (parsed.help) {
    stdout(USAGE);
    return 0;
  }
  const { confirm, json, version, sha256, positionals: args } = parsed;
  const [first, second, third, ...rest] = args;
  if (first === 'try' || first === 'restore') {
    throw new Error(
      `package-preview-command-removed: devkit preview ${first} was removed; use devkit preview add <package-dir | archive.tgz> [project-root] --confirm or devkit preview retire <name> [--version <version>] [project-root] --confirm (pass ./${first} for a directory named ${first})`,
    );
  }
  if (args.some((argument) => argument.startsWith('-'))) throw new Error(USAGE);
  if (sha256 !== undefined && first !== 'add') throw new Error(USAGE);
  if (first === 'add') {
    if (second === undefined || rest.length > 0 || version !== undefined)
      throw new Error(USAGE);
    const result = await previewPackage({
      consumerRoot: third ?? '.',
      source: second,
      ...(sha256 === undefined ? {} : { sha256 }),
      confirm,
    });
    for (const warning of result.warnings) stdout(`⚠ ${warning}`);
    saySkipped(result.skipped, result.receipt.name, stdout);
    const { receipt } = result;
    output.onStepOutput?.({
      name: receipt.name,
      version: receipt.version,
      status: result.status,
      warnings: result.warnings.length,
      skipped: result.skipped.length,
    });
    const origin =
      'commit' in receipt.source
        ? `${receipt.source.commit.slice(0, 12)}${receipt.source.dirty ? ' with uncommitted changes' : ''}`
        : `archive ${receipt.sha256.slice(0, 12)}`;
    stdout(
      result.status === 'dry-run'
        ? `→ would preview ${receipt.name} ${receipt.version} as ${receipt.archive}; run again with --confirm`
        : `✓ ${receipt.name} ${receipt.version} previewed as ${receipt.archive} (${origin}); leave uncommitted for a local trial, commit vendor/ and .devkit/previews/ with the manifests and lockfiles only when releasing, or run devkit preview retire ${receipt.name} --confirm`,
    );
    return sayRules(result.rules, stdout);
  }
  if (first === 'retire') {
    if (second === undefined || rest.length > 0) throw new Error(USAGE);
    const result = await retirePackagePreview({
      consumerRoot: third ?? '.',
      name: second,
      ...(version === undefined ? {} : { version }),
      confirm,
    });
    saySkipped(result.skipped, second, stdout);
    const where = result.manifests.length > 0 ? ` in ${result.manifests.join(', ')}` : '';
    stdout(
      result.status === 'dry-run'
        ? `→ would pin ${second} ${result.pinned}${where} and remove its preview; run again with --confirm`
        : `✓ ${second} pinned at ${result.pinned}${where}; its preview archive and receipt are removed`,
    );
    return sayRules(result.rules, stdout);
  }
  if (second !== undefined || version !== undefined || confirm) throw new Error(USAGE);
  const previews = await inspectPackagePreviews(first ?? '.');
  if (json) {
    stdout(
      JSON.stringify(
        DevkitPreviewOutputSchema.parse({
          schema: 'devkit-preview/v3',
          previews,
        }),
      ),
    );
    return exitOf(previews);
  }
  if (previews.length === 0) {
    stdout('no package previews');
  } else {
    for (const state of previews) {
      stdout(
        state.status === 'intact'
          ? `⚠ ${state.receipt.name} ${state.receipt.version} preview (${state.receipt.sha256.slice(0, 12)}); retire it with devkit preview retire ${state.receipt.name} --confirm`
          : `✗ ${state.name}: ${state.reason}`,
      );
    }
  }
  return exitOf(previews);
}

function exitOf(previews: readonly { status: string }[]): number {
  return previews.some((state) => state.status === 'invalid') ? 1 : 0;
}

if (import.meta.main) {
  process.exit(await runPackagePreviewCli(Bun.argv.slice(2)));
}
