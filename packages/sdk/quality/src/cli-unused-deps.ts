import { type CliCommand, refuse, resolvePath } from './cli-context.ts';
import {
  describeUnusedDependencies,
  findUnusedDependencies,
} from './unused-dependencies.ts';

/**
 * `unused-deps [workspace]`: a consumer calls this instead of carrying it. The check lived
 * as a copied script in four projects — three identical, one drifted by a formatter — so one
 * question had four answers and none of the copies was the original.
 */
export const runUnusedDeps: CliCommand = async (context) => {
  const reports = await findUnusedDependencies({
    workspaceRoot: resolvePath(context, context.paths[0] ?? '.'),
  });
  context.out(describeUnusedDependencies(reports));
  const unused = reports.reduce((total, report) => total + report.unused.length, 0);
  if (unused > 0) {
    return refuse(
      context,
      `\n❌ unused dependencies: ${unused} declared and unreferenced`,
      1,
    );
  }
  context.out('✅ unused dependencies: every declaration is referenced');
  return 0;
};
