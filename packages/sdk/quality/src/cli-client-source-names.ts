import {
  type CliCommand,
  describeFailure,
  listOption,
  refuse,
  resolvePath,
} from './cli-context.ts';
import { inspectClientSourceNames } from './client-source-names.ts';

const CLIENT_SOURCE_NAMES_USAGE =
  'Usage: devkit-quality client-source-names [--root <private-dir>] [--source <client-dir>] [--private-keys <owner/repo,...>] [--json] [client-paths...]';

const ALLOWED_OPTIONS = new Set([
  '--help',
  '--json',
  '--root',
  '--source',
  '--private-keys',
]);

/**
 * `client-source-names`: run from (or targeting `--root`) a private workspace to scan its paired
 * client source checkout (or explicit client-relative paths) for private repository keys,
 * `<repo>/<top>` repository paths, and dated private documents without disclosing the private name
 * list into clean output or modifying the client tree.
 */
export const runClientSourceNames: CliCommand = async (context) => {
  if (context.options.has('--help')) {
    context.out(CLIENT_SOURCE_NAMES_USAGE);
    return 0;
  }
  const unsupported = [...context.options.keys()].filter(
    (option) => !ALLOWED_OPTIONS.has(option),
  );
  if (unsupported.length > 0) {
    return refuse(
      context,
      `client-source-names does not accept ${unsupported.join(', ')}\n${CLIENT_SOURCE_NAMES_USAGE}`,
      2,
    );
  }
  const unknownFlag = context.paths.find((entry) => entry.startsWith('-'));
  if (unknownFlag !== undefined) {
    return refuse(
      context,
      `unknown option ${unknownFlag}\n${CLIENT_SOURCE_NAMES_USAGE}`,
      2,
    );
  }
  const rootOption = context.options.get('--root');
  const sourceOption = context.options.get('--source');
  const privateRoot =
    rootOption === undefined ? context.cwd : resolvePath(context, rootOption);
  const sourceRoot =
    sourceOption === undefined ? undefined : resolvePath(context, sourceOption);
  const extraPrivateKeys = listOption(context, '--private-keys');

  try {
    const report = await inspectClientSourceNames({
      privateRoot,
      ...(sourceRoot === undefined ? {} : { sourceRoot }),
      ...(context.paths.length === 0 ? {} : { paths: context.paths }),
      ...(extraPrivateKeys === undefined ? {} : { extraPrivateKeys }),
    });
    if (context.options.has('--json')) {
      context.out(JSON.stringify(report, null, 2));
      return report.status === 'clean' ? 0 : 1;
    }
    if (report.status === 'clean') {
      context.out(
        `✅ client-source-names: ${report.checkedFiles} file(s) clean (checked ${report.derivedCounts.privateKeys} key(s), ${report.derivedCounts.topLevelPaths} path(s), ${report.derivedCounts.datedDocuments} dated doc(s))`,
      );
      return 0;
    }
    for (const finding of report.findings) {
      context.err(`${finding.file}:${finding.line}: ${finding.kind} (${finding.match})`);
    }
    context.err(
      `❌ client-source-names: ${report.findings.length} private reference(s) found across ${report.checkedFiles} file(s)`,
    );
    return 1;
  } catch (error) {
    return refuse(context, describeFailure(error), 2);
  }
};
