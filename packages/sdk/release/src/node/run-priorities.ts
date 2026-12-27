import { readNodeSettings } from './settings/node-settings.ts';

/**
 * The priority the node gives a project when several wait for its run place: what the setting
 * `priorities` names, or 0. A higher number is admitted before a lower one, and waiters of one
 * priority in the order they began to wait.
 */
export function readNodeRunPriority(
  project: string | null,
  settingsDirectory: string,
): number {
  if (project === null) return 0;
  return (
    readNodeSettings(settingsDirectory, (settings) => settings.priorities)[project] ?? 0
  );
}
