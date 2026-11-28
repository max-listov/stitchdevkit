import { passportProjectOf } from '../../product/passport-project.ts';

/** The passport project of every working directory these processes run in, read once each. */
export async function pm2PassportProjects(
  processes: ReadonlyArray<{ pm2_env: { pm_cwd?: string | undefined } }>,
  read: (directory: string) => Promise<string | null> = passportProjectOf,
): Promise<ReadonlyMap<string, string>> {
  const directories = [
    ...new Set(
      processes
        .map((process) => process.pm2_env.pm_cwd)
        .filter((cwd): cwd is string => cwd !== undefined),
    ),
  ];
  const projects = new Map<string, string>();
  for (const directory of directories) {
    const project = await read(directory);
    if (project !== null) projects.set(directory, project);
  }
  return projects;
}
