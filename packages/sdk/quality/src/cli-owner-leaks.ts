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
import {
  DEVKIT_PRIVATE_NAMES_ENV,
  inspectOwnerLeaks,
  type OwnerLeakFinding,
  type OwnerLeaksReport,
} from './owner-leaks.ts';
import {
  describePrivateNamesSources,
  discoverPrivateNamesSources,
  type PrivateNamesSource,
} from './owner-leaks-discovery.ts';
import { readPassport } from './passport.ts';
import { declaredRepositoryPolicy } from './passport-policy.ts';
import type { Passport } from './passport-schema.ts';
import {
  backlogRootValues,
  documentationRootValues,
} from './repository-layout-schema.ts';

const OWNER_LEAKS_USAGE =
  'Usage: devkit quality owner-leaks [--root <dir>] [--private-names <file>] [--json] [paths...]\n' +
  `Environment: ${DEVKIT_PRIVATE_NAMES_ENV}=<file> supplies an external private-names dictionary when --private-names is omitted.\n` +
  'Auto-discovery (for public/client repositories when neither flag nor env is set): merges $XDG_CONFIG_HOME/devkit/private-names.txt (or $HOME/.config/devkit/private-names.txt) with a paired own-private workspace dictionary (rules.privateNames or .devkit/private-names.txt).';

const ALLOWED_OPTIONS = new Set(['--help', '--json', '--root', '--private-names']);
const ROOT_PRODUCT_METADATA_FILES = ['README.md', 'package.json', '.passport.json'];

function resolveOwnerLeakScanRoots(
  root: string,
  passport: Passport,
  declaredRoots: readonly string[],
): string[] {
  const policy = declaredRepositoryPolicy(passport);
  if (policy === 'own-private') return [...declaredRoots];
  const declaredBacklog = passport.layout?.backlogRoots;
  const backlogRoots =
    declaredBacklog === undefined ? [] : backlogRootValues(declaredBacklog);
  const overlapsBacklog = (candidate: string): boolean =>
    backlogRoots.some(
      (entry) =>
        entry === candidate ||
        entry.startsWith(`${candidate}/`) ||
        candidate.startsWith(`${entry}/`),
    );

  const extraRoots: string[] = [];
  const docCandidates =
    passport.layout?.documentationRoots === undefined
      ? ['docs']
      : documentationRootValues(passport.layout.documentationRoots);
  for (const docRoot of docCandidates) {
    if (!overlapsBacklog(docRoot) && existsSync(path.join(root, docRoot))) {
      extraRoots.push(docRoot);
    }
  }
  for (const metadataFile of ROOT_PRODUCT_METADATA_FILES) {
    if (existsSync(path.join(root, metadataFile))) {
      extraRoots.push(metadataFile);
    }
  }
  return [...new Set([...declaredRoots, ...extraRoots])];
}

function allowedRepositoryIdsOf(passport: Passport | null): string[] {
  if (passport === null) return [];
  const ids = [passport.identity.repositoryId];
  if (passport.identity.originRepositoryId !== undefined) {
    ids.push(passport.identity.originRepositoryId);
  }
  return [...new Set(ids)];
}

function resolveExplicitPrivateNamesSource(
  context: CliContext,
): PrivateNamesSource | undefined {
  const flag = context.options.get('--private-names');
  if (flag !== undefined) {
    const trimmed = flag.trim();
    if (trimmed.length === 0) {
      throw new CodedError(
        'owner-leaks-invalid-private-names',
        'owner-leaks-invalid-private-names: --private-names requires a non-empty file path',
      );
    }
    return { kind: 'cli', filePath: resolvePath(context, trimmed) };
  }
  const envSource = context.environment ?? Bun.env;
  const envValue = envSource[DEVKIT_PRIVATE_NAMES_ENV];
  if (envValue !== undefined) {
    const trimmed = envValue.trim();
    return trimmed.length === 0
      ? undefined
      : { kind: 'env', filePath: resolvePath(context, trimmed) };
  }
  return undefined;
}

function formatOwnerLeakFinding(
  finding: OwnerLeakFinding,
  style: 'cli' | 'check',
): string {
  const guidance =
    finding.kind === 'private-name'
      ? 'personal or private term in public/client source; replace with neutral synthetic placeholder data'
      : 'real owner home path in source; replace with a neutral synthetic placeholder or relative path';
  return style === 'cli'
    ? `${finding.file}:${finding.line}: ${finding.kind} (${finding.match}) — ${guidance}`
    : `  ${finding.file}:${finding.line}  ${finding.kind} (${finding.match}) — ${guidance}`;
}

function formatOwnerLeakCleanSummary(input: {
  ownerHomePathEnabled: boolean;
  privatePatternCount: number;
  sources: readonly PrivateNamesSource[];
  closedNeighbours: number;
  isOwnPrivate: boolean;
}): string {
  const parts: string[] = [];
  if (input.ownerHomePathEnabled) parts.push('owner-home-path');
  if (input.sources.length > 0) {
    parts.push(
      `${input.privatePatternCount} private pattern(s) from ${describePrivateNamesSources(input.sources)}`,
    );
  } else if (!input.isOwnPrivate) {
    parts.push('private-name dictionary not present on this machine');
  }
  if (input.closedNeighbours > 0)
    parts.push(
      `${input.closedNeighbours} folder(s) beside the repository not searched for a dictionary: this account may not read them`,
    );
  return parts.join('; ');
}

const UNREAD_SHOWN = 5;

/** What the check did not read, or nothing when it read every file. */
function formatUnread(unread: OwnerLeaksReport['unread']): string[] {
  if (unread.length === 0) return [];
  const shown = unread.slice(0, UNREAD_SHOWN).map(({ file, why }) => `${file} (${why})`);
  const more = unread.length - shown.length;
  return [
    `ℹ️  not read: ${shown.join(', ')}${more > 0 ? ` and ${more} more, all in owner-leaks --json` : ''}`,
  ];
}

export type PreparedOwnerLeaksCheck =
  | { readonly kind: 'refuse'; readonly message: string; readonly code: number }
  | { readonly kind: 'skip'; readonly reason: string }
  | {
      readonly kind: 'step';
      readonly step: { readonly name: string; run(context: CliContext): Promise<number> };
    };

/** Prepare the `owner leaks` step for `devkit quality check` with auto-discovered external dictionaries. */
export async function prepareOwnerLeaksCheck(input: {
  context: CliContext;
  declared: Passport;
  roots: readonly string[];
  effectivePolicy: ReturnType<typeof declaredRepositoryPolicy>;
  ownerHomePathDeferred: boolean;
}): Promise<PreparedOwnerLeaksCheck> {
  let explicitPrivateNames: PrivateNamesSource | undefined;
  try {
    explicitPrivateNames = resolveExplicitPrivateNamesSource(input.context);
  } catch (error) {
    return { kind: 'refuse', message: describeFailure(error), code: 2 };
  }
  const ownerHomePathEnabled =
    input.effectivePolicy !== 'own-private' && !input.ownerHomePathDeferred;
  let privateNamesSources: PrivateNamesSource[] = [];
  let discoveryError: unknown = null;
  let closedNeighbours = 0;
  try {
    privateNamesSources = await discoverPrivateNamesSources({
      root: input.context.cwd,
      passport: input.declared,
      ...(explicitPrivateNames === undefined
        ? {}
        : { explicitSource: explicitPrivateNames }),
      environment: input.context.environment ?? Bun.env,
      onClosedNeighbour: () => {
        closedNeighbours += 1;
      },
    });
  } catch (error) {
    discoveryError = error;
  }
  if (
    !ownerHomePathEnabled &&
    privateNamesSources.length === 0 &&
    discoveryError === null
  ) {
    return {
      kind: 'skip',
      reason:
        input.effectivePolicy === 'own-private'
          ? 'owner leaks — identity.policy is own-private'
          : 'owner leaks — rules.deferred names owner-home-path',
    };
  }
  const ownerLeakRoots = resolveOwnerLeakScanRoots(
    input.context.cwd,
    input.declared,
    input.roots,
  );
  const allowedRepoIds = allowedRepositoryIdsOf(input.declared);
  return {
    kind: 'step',
    step: {
      name: 'owner leaks',
      run: async (inner) => {
        if (discoveryError !== null) {
          inner.err(describeFailure(discoveryError));
          return 1;
        }
        try {
          const report = await inspectOwnerLeaks({
            root: inner.cwd,
            scanRoots: ownerLeakRoots,
            checkOwnerHomePath: ownerHomePathEnabled,
            ...(privateNamesSources.length === 0
              ? {}
              : { privateNamesFiles: privateNamesSources.map((s) => s.filePath) }),
            allowedRepositoryIds: allowedRepoIds,
          });
          for (const line of formatUnread(report.unread)) inner.out(line);
          if (report.status === 'clean') {
            const summary = formatOwnerLeakCleanSummary({
              ownerHomePathEnabled: report.ownerHomePathEnabled,
              privatePatternCount: report.privatePatternCount,
              sources: privateNamesSources,
              closedNeighbours,
              isOwnPrivate: input.effectivePolicy === 'own-private',
            });
            inner.out(
              `✅ owner leaks: ${report.checkedFiles} file(s) clean (${summary})`,
            );
            return 0;
          }
          for (const finding of report.findings) {
            inner.err(formatOwnerLeakFinding(finding, 'check'));
          }
          inner.err(
            `❌ owner leaks: ${report.findings.length} finding(s) across ${report.checkedFiles} file(s)`,
          );
          return 1;
        } catch (error) {
          inner.err(describeFailure(error));
          return 1;
        }
      },
    },
  };
}

/**
 * `owner-leaks`: scan repository files (or explicit paths) for structural real OS home paths
 * (`owner-home-path`) and, when an explicit or auto-discovered private-names dictionary is
 * available, for private words and `prefix:` substrings (`private-name`).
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
    const explicitSource = resolveExplicitPrivateNamesSource(context);
    const passport = await readPassport(root);
    let closedNeighbours = 0;
    const sources = await discoverPrivateNamesSources({
      root,
      passport,
      ...(explicitSource === undefined ? {} : { explicitSource }),
      environment: context.environment ?? Bun.env,
      onClosedNeighbour: () => {
        closedNeighbours += 1;
      },
    });
    let scanRoots: string[] | undefined;
    if (context.paths.length === 0) {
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
      ...(sources.length === 0
        ? {}
        : { privateNamesFiles: sources.map((source) => source.filePath) }),
      allowedRepositoryIds: allowedRepositoryIdsOf(passport),
    });

    if (context.options.has('--json')) {
      context.out(JSON.stringify(report, null, 2));
      return report.status === 'clean' ? 0 : 1;
    }
    for (const line of formatUnread(report.unread)) context.out(line);
    if (report.status === 'clean') {
      const summary = formatOwnerLeakCleanSummary({
        ownerHomePathEnabled: report.ownerHomePathEnabled,
        privatePatternCount: report.privatePatternCount,
        sources,
        closedNeighbours,
        isOwnPrivate:
          passport !== null && declaredRepositoryPolicy(passport) === 'own-private',
      });
      context.out(`✅ owner-leaks: ${report.checkedFiles} file(s) clean (${summary})`);
      return 0;
    }
    for (const finding of report.findings) {
      context.err(formatOwnerLeakFinding(finding, 'cli'));
    }
    context.err(
      `❌ owner-leaks: ${report.findings.length} finding(s) across ${report.checkedFiles} file(s)`,
    );
    return 1;
  } catch (error) {
    return refuse(context, describeFailure(error), 2);
  }
};
