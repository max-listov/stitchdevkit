interface PredecessorPartition {
  name: string;
  markers: readonly string[];
}

/** Every independent case owns a manager; exact names never match neighboring controls. */
export const predecessorPartitions = {
  forward: {
    name: 'engine authenticates native predecessor, preserves actual exit 1 and verifies fixed then ordinary Next',
    markers: ['NATIVE_PM2_EXACT_FORWARD_VERIFIED'],
  },
  strict: {
    name: 'native refusal controls preserve stopped checkpoints',
    markers: [
      'NATIVE_PM2_STRICT_exit7_REFUSED',
      'NATIVE_PM2_STRICT_killed_REFUSED',
      'NATIVE_PM2_STRICT_mismatch_REFUSED',
      'NATIVE_PM2_STRICT_before-stop_REFUSED',
      'NATIVE_PM2_STRICT_CONTROLS_VERIFIED',
    ],
  },
  recovery: {
    name: 'native stopped-checkpoint recovery is scoped and consumed exactly once',
    markers: ['NATIVE_PM2_SCOPED_RECOVERY_VERIFIED'],
  },
  child: {
    name: 'native surviving child and its listener refuse replacement',
    markers: ['NATIVE_PM2_SURVIVING_CHILD_REFUSED'],
  },
  listener: {
    name: 'native occupied predecessor port refuses replacement',
    markers: ['NATIVE_PM2_SURVIVING_LISTENER_REFUSED'],
  },
  successor: {
    name: 'successor runtime error remains a VERIFY refusal after the old shutdown log boundary',
    markers: ['NATIVE_PM2_SUCCESSOR_LOG_REFUSAL_VERIFIED'],
  },
} satisfies Record<string, PredecessorPartition>;
