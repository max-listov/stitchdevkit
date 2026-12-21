import { existsSync } from 'node:fs';
import path from 'node:path';
import { CodedError } from '../../src/coded-error.ts';
import {
  type CliCommand,
  type CliContext,
  describeFailure,
  refuse,
  resolvePath,
} from './cli-context.ts';
import { DEVKIT_PRIVATE_NAMES_ENV, inspectOwnerLeaks } from './owner-leaks.ts';
import { readPassport } from './passport.ts';
import { declaredRepositoryPolicy } from './passport-policy.ts';
import type { Passport } from './passport-schema.ts';
import { backlogRootValues } from './repository-layout-schema.ts';

const OWNER_LEAKS_USAGE =
  'Usage: devkit-quality owner-leaks [--root <dir>] [--private-names <file>] [--json] [paths...]\n' +
  `Environment: ${DEVKIT_PRIVATE_NAMES_ENV}=<file> supplies an external private-names dictionary when --private-names is omitted.`;

const ALLOWED_OPTIONS = new Set(['--help', '--json', '--root', '--private-names']);

export function resolveOwnerLeakScanRoots(
  root: string,
  passport: Passport,
  declaredRoots: readonly string[],
): string[] {
  const policy = declaredRepositoryPolicy(passport);
  const declaredBacklog = passport.layout?.backlogRoots;
  const backlogRoots =
    declaredBacklog === undefined ? [] : backlogRootValues(declaredBacklog);
  const includeDocs =
    policy !== 'own-private' &&
    existsSync(path.join(root, 'docs')) &&
    !backlogRoots.some((entry) => entry === 'docs' || entry.startsWith('docs/'));
  return [...declaredRoots, ...(includeDocs ? ['docs'] : [])];
}

export function resolvePrivateNamesOption(context: CliContext): string | undefined {
  const flag = context.options.get('--private-names');
  if (flag !== undefined) {
    const trimmed = flag.trim();
    if (trimmed.length === 0) {
      throw new CodedError(
        'owner-leaks-invalid-private-names',
        'owner-leaks-invalid-private-names: --private-names requires a non-empty file path',
      );
    }
    return resolvePath(context, trimmed);
  }
  const envSource = context.environment ?? Bun.env;
  const envValue = envSource[DEVKIT_PRIVATE_NAMES_ENV];
  if (envValue !== undefined) {
    const trimmed = envValue.trim();
    return trimmed.length === 0 ? undefined : resolvePath(context, trimmed);
  }
  return undefined;
}

/**
 * `owner-leaks`: scan repository files (or explicit paths) for structural real OS home paths
 * (`owner-home-path`) and, when `--private-names <file>` or `DEVKIT_PRIVATE_NAMES` is supplied,
 * for private words and `prefix:` substrings (`private-name`).
 */
export const runOwnerLeaks: CliCommand = async (context) => {
  if (context.options.has('--help')) {
    context.out(OWNER_LEAKS_USAGE);
    return 0;
  }
  const unsupported = [...context.options.keys()].filter(
    (option) => !ALLOWED_OPTIONS.has(option),
  );
  if (unsupported.length > 0) {
    return refuse(
      context,
      `owner-leaks does not accept ${unsupported.join(', ')}\n${OWNER_LEAKS_USAGE}`,
      2,
    );
  }
  const unknownFlag = context.paths.find((entry) => entry.startsWith('-'));
  if (unknownFlag !== undefined) {
    return refuse(context, `unknown option ${unknownFlag}\n${OWNER_LEAKS_USAGE}`, 2);
  }
  const rootOption = context.options.get('--root');
  const root = rootOption === undefined ? context.cwd : resolvePath(context, rootOption);

  try {
    const privateNamesFile = resolvePrivateNamesOption(context);
    let scanRoots: string[] | undefined;
    if (context.paths.length === 0) {
      const passport = await readPassport(root);
      const declaredRoots = passport?.rules?.scan?.roots;
      if (passport !== null && declaredRoots !== undefined) {
        scanRoots = resolveOwnerLeakScanRoots(root, passport, declaredRoots);
      }
    }

    const report = await inspectOwnerLeaks({
      root,
      ...(scanRoots === undefined ? {} : { scanRoots }),
      ...(context.paths.length === 0 ? {} : { paths: context.paths }),
      checkOwnerHomePath: true,
      ...(privateNamesFile === undefined ? {} : { privateNamesFile }),
    });

    if (context.options.has('--json')) {
      context.out(JSON.stringify(report, null, 2));
      return report.status === 'clean' ? 0 : 1;
    }
    if (report.status === 'clean') {
      const dictSummary =
        report.privatePatternCount > 0
          ? `, ${report.privatePatternCount} private pattern(s)`
          : '';
      context.out(
        `✅ owner-leaks: ${report.checkedFiles} file(s) clean (owner-home-path${dictSummary})`,
      );
      return 0;
    }
    for (const finding of report.findings) {
      context.err(`${finding.file}:${finding.line}: ${finding.kind} (${finding.match})`);
    }
    context.err(
      `❌ owner-leaks: ${report.findings.length} finding(s) across ${report.checkedFiles} file(s)`,
    );
    return 1;
  } catch (error) {
    return refuse(context, describeFailure(error), 2);
  }
};
