import { resolveIssuedPortForProcess } from '../contract/environment.ts';
import type { ReleaseProject } from '../contract/project.ts';
import { getReleaseProcesses } from '../contract/project.ts';
import { createRevisionBoundSystemdUnit } from './systemd-boot-binding.ts';

type RevisionBoundSystemdUnit = NonNullable<
  ReturnType<typeof createRevisionBoundSystemdUnit>
>;

/**
 * The standby units of a release: one for every managed role that reads a port the node issued
 * a standby port for, rendered by the same function as its canonical unit and written beside it
 * when the release is prepared, so the bytes a handoff installs are the release's own.
 */
export function createStandbySystemdUnits(input: {
  project: ReleaseProject;
  releaseSha: string;
  issuedPorts: Readonly<Record<string, string>> | undefined;
  /** The standby ports the node issued, by the declared name of the port they stand in for. */
  standbyPorts: Readonly<Record<string, string>> | undefined;
}): RevisionBoundSystemdUnit[] {
  const bindings = input.project.processSupervisor.runtimeBindings;
  const standbyPorts = input.standbyPorts ?? {};
  if (bindings?.kind !== 'systemd' || Object.keys(standbyPorts).length === 0) return [];
  const processes = new Map(
    getReleaseProcesses(input.project).map((process) => [process.name, process]),
  );
  return Object.entries(bindings.processes)
    .sort(([left], [right]) => left.localeCompare(right))
    .flatMap(([processName, binding]) => {
      const releaseProcess = processes.get(processName);
      if (releaseProcess?.singleInstance !== undefined) return [];
      const portEnv = releaseProcess?.portEnv ?? [];
      /* Keyed as the node issued them, bare or scoped to the role's target, so they replace theirs. */
      const ports = Object.fromEntries(
        Object.entries(standbyPorts).filter(([key, port]) =>
          portEnv.some(
            (name) =>
              resolveIssuedPortForProcess(input.project, processName, name, {
                [key]: port,
              }) !== undefined,
          ),
        ),
      );
      if (Object.keys(ports).length === 0) return [];
      const unit = createRevisionBoundSystemdUnit({
        project: input.project,
        releaseSha: input.releaseSha,
        processName,
        binding,
        issuedPorts: input.issuedPorts,
        standbyPorts: ports,
      });
      return unit ? [unit] : [];
    });
}
