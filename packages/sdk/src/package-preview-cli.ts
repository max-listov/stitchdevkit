#!/usr/bin/env -S bun --no-env-file
import { z } from 'zod';
import {
  inspectPackagePreviews,
  PackagePreviewReceiptSchema,
  previewPackage,
  retirePackagePreview,
} from './package-preview.ts';

const USAGE = [
  'Usage: devkit preview [project-root] [--json]',
  '       devkit preview add <package-dir> [project-root] [--confirm]',
  '       devkit preview retire <name> --version <version> [project-root] [--confirm]',
  '',
  'A preview is the archive of a family package’s working tree, committed with a private',
  'consumer under vendor/<package>/ with a receipt in .devkit/previews/, so the consumer releases',
  'with a version the package has not published yet. add packs the tree (its prepack builds it)',
  'and points every manifest that declares the package at the archive; retire pins the published',
  'version and removes the archive and its receipt. Without --confirm both say what they would do.',
  'DevKit itself is previewed from its checkout: bun run dev:deliver --consumer <dir> --preview.',
].join('\n');

export const DevkitPreviewOutputSchema = z.strictObject({
  schema: z.literal('devkit-preview/v1'),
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
export type DevkitPreviewOutput = z.infer<typeof DevkitPreviewOutputSchema>;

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

/** Run `devkit preview`; exit 0 unless a preview the consumer holds is not intact. */
export async function runPackagePreviewCli(
  argv: readonly string[],
  output: { stdout?: (line: string) => void } = {},
): Promise<number> {
  const stdout = output.stdout ?? ((line: string) => console.log(line));
  const args = [...argv];
  if (takeFlag(args, '--help') || takeFlag(args, '-h')) {
    stdout(USAGE);
    return 0;
  }
  const confirm = takeFlag(args, '--confirm');
  const json = takeFlag(args, '--json');
  const version = takeValue(args, '--version');
  if (args.some((argument) => argument.startsWith('-'))) throw new Error(USAGE);
  const [first, second, third, ...rest] = args;
  if (first === 'add') {
    if (second === undefined || rest.length > 0 || version !== undefined)
      throw new Error(USAGE);
    const result = await previewPackage({
      consumerRoot: third ?? '.',
      packageRoot: second,
      confirm,
    });
    for (const warning of result.warnings) stdout(`⚠ ${warning}`);
    const { receipt } = result;
    stdout(
      result.status === 'dry-run'
        ? `→ would preview ${receipt.name} ${receipt.version} as ${receipt.archive}; run again with --confirm`
        : `✓ ${receipt.name} ${receipt.version} previewed as ${receipt.archive} (${receipt.source.commit.slice(0, 12)}${receipt.source.dirty ? ' with uncommitted changes' : ''}); commit vendor/ and .devkit/previews/ with the manifests and lockfiles`,
    );
    return 0;
  }
  if (first === 'retire') {
    if (second === undefined || version === undefined || rest.length > 0)
      throw new Error(USAGE);
    const result = await retirePackagePreview({
      consumerRoot: third ?? '.',
      name: second,
      version,
      confirm,
    });
    stdout(
      result.status === 'dry-run'
        ? `→ would pin ${second} ${version} in ${result.manifests.join(', ')} and remove its preview; run again with --confirm`
        : `✓ ${second} pinned at ${version} in ${result.manifests.join(', ')}; its preview archive and receipt are removed`,
    );
    return 0;
  }
  if (second !== undefined || version !== undefined || confirm) throw new Error(USAGE);
  const previews = await inspectPackagePreviews(first ?? '.');
  if (json)
    stdout(
      JSON.stringify(
        DevkitPreviewOutputSchema.parse({ schema: 'devkit-preview/v1', previews }),
      ),
    );
  else if (previews.length === 0) stdout('no package previews');
  else
    for (const state of previews)
      stdout(
        state.status === 'intact'
          ? `⚠ ${state.receipt.name} ${state.receipt.version} preview (${state.receipt.sha256.slice(0, 12)}); retire it once published: devkit preview retire ${state.receipt.name} --version ${state.receipt.version} --confirm`
          : `✗ ${state.name}: ${state.reason}`,
      );
  return previews.some((state) => state.status === 'invalid') ? 1 : 0;
}

if (import.meta.main) {
  process.exit(await runPackagePreviewCli(Bun.argv.slice(2)));
}
