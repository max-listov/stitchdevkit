import { type CliCommand, describeFailure, resolvePath } from './cli-context.ts';
import { passportMigrationLane } from './cli-lanes.ts';

/**
 * `passport [--migrate] [root...]`: report, or with `--migrate` perform, the rename of a
 * repository's passport document.
 *
 * The document changed its name and nothing else, so the migration is a rename — and the
 * refusal a stale repository gets names this command. Reporting is the default and
 * `--migrate` is the act: a fleet is looked at before it is edited, and a command whose
 * bare form rewrites files is one nobody runs to find out.
 */
export const runPassport: CliCommand = async (context) => {
  const write = context.options.has('--migrate');
  const roots = context.paths.length > 0 ? context.paths : [context.cwd];
  const migration = await passportMigrationLane();
  let refused = false;
  for (const root of roots) {
    try {
      context.out(
        migration.describePassportMigration(
          migration.migratePassport({ root: resolvePath(context, root), write }),
          write,
        ),
      );
    } catch (error) {
      /*
       * A refusal from the migration already names the repository it is about, and
       * a fleet run over twelve checkouts printing the root twice reads like two
       * different paths at a glance. Anything else might not name it at all.
       */
      const message = describeFailure(error);
      context.err(
        error instanceof migration.PassportMigrationRefusal
          ? message
          : `${root}: ${message}`,
      );
      refused = true;
    }
  }
  return refused ? 1 : 0;
};
