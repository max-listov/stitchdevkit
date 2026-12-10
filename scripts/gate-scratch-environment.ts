/**
 * The scratch root of the `bun run gates` run a stage belongs to, which outlives every stage of it.
 * A module of its own because the gate, its stages and the Go toolchain cache all read it, and the
 * toolchain is imported by fixtures that must not load the gate's test runner to learn one name.
 */
export const GATE_SCRATCH_ENVIRONMENT = 'DEVKIT_GATE_SCRATCH';
