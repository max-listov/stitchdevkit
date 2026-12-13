import { loadOnDemand } from '../../src/load-on-demand.ts';

/** Each command initializes only the reporting/journal/parser lane it actually uses. */

export const epochsLane = () => loadOnDemand(() => import('./epoch-conformance.ts'));
export const epochDueLane = () => loadOnDemand(() => import('./epoch-due.ts'));
export const declaredRequirementsLane = () =>
  loadOnDemand(() => import('./declared-requirements.ts'));
export const changelogSummaryLane = () =>
  loadOnDemand(() => import('./changelog-summary-check.ts'));
