import { loadOnDemand } from '../../src/load-on-demand.ts';

/** Each command initializes only the reporting/journal/parser lane it actually uses. */
// load-on-demand: only `epochs` reads the journals.
export const epochsLane = () => loadOnDemand(() => import('./epoch-conformance.ts'));
// load-on-demand: only `epochs --due` counts the days.
export const epochDueLane = () => loadOnDemand(() => import('./epoch-due.ts'));
// load-on-demand: only `declared-requirements` parses the sources.
export const declaredRequirementsLane = () =>
  loadOnDemand(() => import('./declared-requirements.ts'));
// load-on-demand: only a repository with a summary rule asks for it.
export const changelogSummaryLane = () =>
  loadOnDemand(() => import('./changelog-summary-check.ts'));
