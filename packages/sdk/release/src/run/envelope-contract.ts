import { z } from 'zod';

/**
 * An ephemeral deployment is the only class of load on a machine with no
 * resource envelope, and both times a shared host fell over it came from there.
 *
 * The deployment profiles gave a gate run its own bindings — ports, state root,
 * a temporary database, a TTL — which is enough for two runs not to see each
 * other and not nearly enough for them not to kill the machine: bindings say
 * what a run may *reach*, never what it may *consume*. Managed applications
 * have carried CPU and memory quotas in their rendered units all along. A gate
 * run is the same kind of deployment, only ephemeral, so it gets the same kind
 * of envelope.
 *
 * Resource ceilings are node policy. An operation may request smaller limits;
 * placement, concurrency and the combined share remain the node's decision.
 */
export const RunBudgetSchema = z.strictObject({
  /** The run dies at this ceiling. The host does not. */
  memoryMb: z.number().int().positive(),
  /**
   * In systemd's units, where 100% is one core: a run allowed two cores
   * declares 200%. Capping this at 100 would have meant every run on every
   * machine is single-core, which is not a budget so much as a handicap.
   */
  cpuPercent: z.number().positive(),
  /** How much its own scratch root may hold before the run is failed. */
  scratchMb: z.number().int().positive(),
});
export type RunBudget = z.infer<typeof RunBudgetSchema>;

/** The systemd slice the runs of a node are placed in, and the part of it they may hold. */
export const RunSliceSchema = z.strictObject({
  slice: z.string().regex(/^[A-Za-z0-9_.-]+\.slice$/, {
    error: 'is a systemd slice name such as dev-workload.slice',
  }),
  /**
   * The part of the slice that every run together may hold, of its memory and of its CPU alike.
   *
   * The slice is shared with the node's other tenants, and the slice's limits, not the
   * machine's, are what kill a run. Absent, no share of the slice is checked: memory is
   * not checked at all and the CPU budget is judged against the whole machine.
   */
  slicePercent: z.number().positive().max(100).optional(),
});

/**
 * What the node allows runs to take *together*.
 *
 * A per-run budget alone does not stop two runs from taking the machine: two runs at 99% CPU
 * each are within their budgets and the host is still gone. The share is what makes "two runs
 * cannot do this by construction" a construction rather than a hope, and there is one of it:
 * `placement.slicePercent` divides the slice's memory and its CPU alike
 * (`run/envelope-share.ts`). Whether a policy fits is not decidable here — the budget is in
 * systemd's per-core units and the capacity needs the core count and the slice's limits — so
 * it is decided in `resolveRunEnvelope`, where those are known.
 */
export const RunEnvelopePolicySchema = z.strictObject({
  budget: RunBudgetSchema,
  /** Disposable children do not inherit the caller's control-plane OOM protection. */
  oomScoreAdjust: z.number().int().min(0).max(1000).optional(),
  concurrentRuns: z.number().int().positive(),
  /** Free bytes retained after all outstanding scratch allocations on this filesystem. */
  diskReserveBytes: z.number().int().nonnegative().optional(),
  /** Existing node-owned Bun cache; managed writers and maintenance share admission. */
  installCacheRoot: z.string().startsWith('/').optional(),
  /**
   * Where runs register to be counted against `concurrentRuns`, when that is not
   * the node's state root.
   *
   * The envelope exists for unprivileged runs — a release gate runs as its own
   * user — and the node state root is root's, so such a run could not register
   * at all and failed with `EACCES` before its first test. The operator names a
   * directory the run's user may write; absent, the state root is used as before.
   */
  admissionRoot: z.string().startsWith('/').optional(),
  /**
   * Where the run's scope lives, when not in the caller's own user manager.
   *
   * A user scope lands in `user.slice`, and a host that caps that slice for the
   * people logged into it — their shells and editors — has no room left there
   * for a gate: the kernel's memcg killer fired on the shared slice and took the
   * gate with it. `system` places the scope in the named slice of the system
   * manager instead. Only root can open it; an unprivileged run started inside
   * such a scope by root recognises it and does not open another.
   */
  placement: RunSliceSchema.extend({ manager: z.literal('system') }).optional(),
});
export type RunEnvelopePolicy = z.infer<typeof RunEnvelopePolicySchema>;
