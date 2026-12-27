import { canonicalDigest } from '../../../src/canonical-json.ts';
import type { ReleaseProject } from '../contract/project.ts';

/** Only opt-in declarations add identity; unmodified candidates retain their shape. */
export function commandResourceIdentity(project: ReleaseProject): {
  commandResourceDigest?: string;
} {
  const commands = {
    install: project.commands.install,
    generate: project.commands.generate,
    gates: project.commands.gates,
    build: project.commands.build,
    postBuild: project.commands.postBuild,
    ...Object.fromEntries(
      Object.entries(project.componentCommands?.gates ?? {}).map(([id, command]) => [
        `gate:${id}`,
        command,
      ]),
    ),
    ...Object.fromEntries(
      Object.entries(project.componentCommands?.builds ?? {}).map(([id, command]) => [
        `build:${id}`,
        command,
      ]),
    ),
  };
  const selected = Object.fromEntries(
    Object.entries(commands).filter(
      ([, command]) => command?.buildResourceLimits !== undefined,
    ),
  );
  return Object.keys(selected).length === 0
    ? {}
    : { commandResourceDigest: canonicalDigest(selected) };
}

export function assertCommandResourceIdentity(
  project: ReleaseProject,
  recorded: { commandResourceDigest?: string },
): void {
  if (
    commandResourceIdentity(project).commandResourceDigest !==
    recorded.commandResourceDigest
  ) {
    throw new Error(
      'candidate-command-resource-limits-changed: prepare a fresh candidate',
    );
  }
}
