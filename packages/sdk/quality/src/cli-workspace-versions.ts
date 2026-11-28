import { type CliCommand, describeFailure, refuse, resolvePath } from './cli-context.ts';
import {
  describeWorkspaceVersionReport,
  inspectWorkspaceVersions,
} from './workspace-versions.ts';

/**
 * `workspace-versions [root]`: refuse `"version"` in private internal workspace packages unless
 * explicitly allowlisted in `.passport.json` under `rules.workspaceVersions.allow`.
 */
export const runWorkspaceVersions: CliCommand = async (context) => {
  for (const flag of context.options.keys()) {
    return refuse(context, `workspace-versions does not accept ${flag}`, 2);
  }
  if (context.paths.length > 1) {
    return refuse(context, 'Usage: devkit-quality workspace-versions [root]', 2);
  }
  const root = resolvePath(context, context.paths[0] ?? '.');
  let report: Awaited<ReturnType<typeof inspectWorkspaceVersions>>;
  try {
    report = await inspectWorkspaceVersions({ root });
  } catch (error) {
    return refuse(context, describeFailure(error), 1);
  }
  for (const line of describeWorkspaceVersionReport(report)) {
    if (line.startsWith('✗')) context.err(line);
    else context.out(line);
  }
  if (report.findings.length > 0) {
    return refuse(
      context,
      `❌ workspace versions: ${report.findings.length} violation(s) across ${report.packages.length} workspace package(s)`,
      1,
    );
  }
  if (report.status === 'no-workspaces') {
    context.out('✅ workspace versions: repository declares no workspace packages');
    return 0;
  }
  const allowlisted = report.packages.filter(
    (pkg) => pkg.status === 'allowlisted',
  ).length;
  const suffix = allowlisted > 0 ? `, ${allowlisted} allowlisted` : '';
  context.out(
    `✅ workspace versions: ${report.packages.length} workspace package(s) clean${suffix}`,
  );
  return 0;
};
