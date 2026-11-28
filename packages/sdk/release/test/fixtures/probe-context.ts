import { portableProject } from './portable-project.ts';

/** What a probe is handed when the engine runs it: a fixture project, a SHA, and the release environment. */
export function probeContext(environment: Readonly<Record<string, string>>) {
  return {
    project: portableProject,
    sha: 'a'.repeat(40),
    releaseRoot: '/srv/example-service/releases/fixture',
    stateRoot: '/srv/example-service/state',
    environment,
    processBindings: {},
  };
}
