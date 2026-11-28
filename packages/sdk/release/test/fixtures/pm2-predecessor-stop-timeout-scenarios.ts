/** The stop window every successor declares, and the one a sufficient predecessor declares. */
export const WINDOW_MS = 12_000;

export interface StopTimeoutScenario {
  oldTimeoutMs?: number;
  graph?: boolean;
  tamper?: 'pid' | 'cwd' | 'generation' | 'readback';
  refusal?: string;
  interrupt?: boolean;
}

/** The proof and each of its refusal controls, by name. */
export const STOP_TIMEOUT_SCENARIOS: Readonly<Record<string, StopTimeoutScenario>> = {
  accepted: { oldTimeoutMs: WINDOW_MS },
  unproven: { refusal: 'unproven' },
  insufficient: { oldTimeoutMs: 2_000, refusal: 'insufficient' },
  'insufficient-graph': { oldTimeoutMs: 2_000, graph: true, refusal: 'insufficient' },
  'tamper-pid': { oldTimeoutMs: WINDOW_MS, tamper: 'pid', refusal: 'instance-unproven' },
  'tamper-cwd': { oldTimeoutMs: WINDOW_MS, tamper: 'cwd', refusal: 'instance-unproven' },
  'tamper-generation': {
    oldTimeoutMs: WINDOW_MS,
    tamper: 'generation',
    refusal: 'instance-unproven',
  },
  'tamper-readback': {
    oldTimeoutMs: WINDOW_MS,
    tamper: 'readback',
    refusal: 'readback-changed',
  },
  interrupted: { oldTimeoutMs: WINDOW_MS, interrupt: true },
};

/**
 * The scenarios each PM2 daemon runs. A scenario owns fixed process names, so one daemon runs its
 * scenarios one after another; the scenarios spend their time waiting for processes to start and
 * drain, so the groups run side by side, each with a daemon of its own.
 */
export const STOP_TIMEOUT_SCENARIO_GROUPS: readonly (readonly string[])[] = [
  ['accepted', 'unproven', 'insufficient'],
  ['insufficient-graph', 'tamper-pid', 'tamper-cwd'],
  ['tamper-generation', 'tamper-readback', 'interrupted'],
];

/** What a fixture run selects through the environment its runner hands it. */
export const STOP_TIMEOUT_SCENARIOS_ENVIRONMENT = 'DEVKIT_PM2_STOP_TIMEOUT_SCENARIOS';
