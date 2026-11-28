import path from 'node:path';
import { z } from 'zod';
import { AbsolutePathSchema, absolutePath } from '../../../../src/absolute-path.ts';
import { Sha256HexSchema, UtcInstantSchema } from '../../../../src/index.ts';

/**
 * A long piece of work that is not a transition of a declared target.
 *
 * The neighbour of a runtime operation, sharing its durability and none of its
 * identity. Asked before it was built whether arbitrary long work should simply
 * BE an operation, the operation record answered for itself: it is required to
 * carry `definitionId`, `definitionRevision`, `planDigest` and a `run` repeating
 * the same three. An operation is not «a long action that outlives its caller» but
 * «a transition of a declared definition of a known revision along a plan whose
 * digest is recorded». A seventy-gigabyte upload has none of the four and would
 * have to forge all four: a fictitious definition, an invented revision, and the
 * digest of a plan that does not exist. That is the exact class of defect this
 * package removed twice in one day — an invented identity where there is none —
 * and the alternative, weakening the operation's own fencing, would make
 * `expectedDefinitionRevision` stop meaning what it promises for everyone using
 * it.
 *
 * So: a separate record, the same machinery underneath. What is reused is time —
 * phases, status, observation, cancellation, outliving the caller — because that
 * part was never about targets.
 *
 * The two things only a node can give, and the whole reason this exists rather
 * than a detached process: surviving a REBOOT of the machine, and rights fixed by
 * a declaration rather than by a string from the caller.
 */

/**
 * One value a declared job takes, described so the node can check it.
 *
 * `path` is its own kind rather than a string with a convention, and it is the one
 * that must name its roots. A free string reaching `argv` is not a shell injection
 * — nothing here goes through a shell — but a path is an authority: «back up this
 * directory» with an unbounded directory is the whole filesystem. The roots are
 * the declaration's, never the caller's.
 */
export const NodeJobParameterSchema = z
  .strictObject({
    name: z
      .string()
      .regex(/^[a-z][a-z0-9-]*$/)
      .max(64),
    kind: z.enum(['string', 'integer', 'boolean', 'enum', 'path']),
    /** The permitted values, for `enum` and for nothing else. */
    values: z.array(z.string().min(1).max(128)).min(1).max(32).optional(),
    /** The roots a `path` value must sit under, for `path` and nothing else. */
    roots: z.array(AbsolutePathSchema).min(1).max(8).optional(),
    maxLength: z.number().int().min(1).max(4_096).default(512),
    required: z.boolean().default(true),
  })
  .superRefine((value, context) => {
    if (value.kind === 'enum' && value.values === undefined)
      context.addIssue({
        code: 'custom',
        path: ['values'],
        message: 'an enum parameter must name the values it accepts',
      });
    if (value.kind !== 'enum' && value.values !== undefined)
      context.addIssue({
        code: 'custom',
        path: ['values'],
        message: `values belongs to an enum parameter; this one is ${value.kind}`,
      });
    /*
     * The half that makes `path` worth having as its own kind. Without roots it is
     * a string wearing a type, and the declaration would read as a restriction
     * while restricting nothing — which is exactly the defect measured in a pm2
     * target's declared owner on the same day this was written.
     */
    if (value.kind === 'path' && value.roots === undefined)
      context.addIssue({
        code: 'custom',
        path: ['roots'],
        message: 'a path parameter must name the roots its value may sit under',
      });
    if (value.kind !== 'path' && value.roots !== undefined)
      context.addIssue({
        code: 'custom',
        path: ['roots'],
        message: `roots belongs to a path parameter; this one is ${value.kind}`,
      });
  });
export type NodeJobParameter = z.infer<typeof NodeJobParameterSchema>;

/**
 * What the node reserves for one job, and what each half of it actually does.
 *
 * `timeoutMs` is enforced: the process is killed and the job ends `failed` with the
 * timeout as its reason. `reserveMemoryMb` is an ADMISSION reservation and not a
 * kernel cap — the node refuses to start the job when the machine cannot spare
 * that much, and does not stop it from exceeding it afterwards. The distinction is
 * written here because a value that reads as a cap and is not one is worse than no
 * value: the same shape as a declared owner nothing verified.
 */
export const NodeJobLimitsSchema = z.strictObject({
  timeoutMs: z
    .number()
    .int()
    .min(1_000)
    .max(24 * 60 * 60 * 1_000),
  /** Refused before it starts when the machine cannot spare this; never a cap. */
  reserveMemoryMb: z.number().int().min(16).max(131_072),
  resourceClass: z.enum(['light', 'heavy']),
});

const PLACEHOLDER = /\{([a-z][a-z0-9-]*)\}/g;

export const DeclaredNodeJobSchema = z
  .strictObject({
    name: z
      .string()
      .regex(/^[a-z][a-z0-9-]*$/)
      .max(64),
    label: z.string().min(1).max(200),
    /** The executable, from the declaration. No part of it comes from a caller. */
    command: absolutePath('a job command must be an absolute path'),
    /**
     * The argument vector, as a template the node fills in.
     *
     * `{name}` stands for a declared parameter's value and stands for a whole
     * argument, never for part of one: a placeholder inside a longer string would
     * let a value change what the argument means, which is the thing a template is
     * for avoiding. This is the same rule the backlog root patterns hold for `*`,
     * and it was learnt there by a root whose segment satisfied the wrong branch.
     */
    args: z.array(z.string().min(1).max(512)).max(32).default([]),
    parameters: z.array(NodeJobParameterSchema).max(8).default([]),
    limits: NodeJobLimitsSchema,
    /**
     * What happens to this job when the node comes back.
     *
     * `false` — the default — means it is declared `interrupted` with the reason,
     * never silently gone. `true` means the node runs it again from the start, and
     * a job may only declare it when running it twice is the same as running it
     * once: the declaration is where that promise belongs, because the node cannot
     * discover it.
     */
    resumable: z.boolean().default(false),
  })
  .superRefine((value, context) => {
    const declared = new Set(value.parameters.map((parameter) => parameter.name));
    const used = new Set<string>();
    for (const argument of value.args) {
      for (const match of argument.matchAll(PLACEHOLDER)) {
        const name = match[1];
        if (name === undefined) continue;
        used.add(name);
        if (!declared.has(name))
          context.addIssue({
            code: 'custom',
            path: ['args'],
            message: `{${name}} names no declared parameter of this job`,
          });
        if (match[0] !== argument)
          context.addIssue({
            code: 'custom',
            path: ['args'],
            message: `{${name}} stands for a whole argument; ${argument} embeds it in a longer one`,
          });
      }
    }
    /*
     * A parameter no argument uses is the defect this whole release is about: a
     * declared value read by nobody, which the caller reasonably believes means
     * something. Refused at the declaration, where it costs one line to fix.
     */
    for (const parameter of value.parameters) {
      if (used.has(parameter.name)) continue;
      context.addIssue({
        code: 'custom',
        path: ['parameters'],
        message: `${parameter.name} is declared and no argument uses it, so nothing would read the value a caller supplies`,
      });
    }
  });
export type DeclaredNodeJob = z.infer<typeof DeclaredNodeJobSchema>;

export const NodeJobCatalogSchema = z.strictObject({
  schema: z.literal('node-job-catalog/v1'),
  nodeId: z.string().min(1).max(128),
  /**
   * What this node can be asked to run, and nothing else.
   *
   * The command is deliberately not here. A caller needs the name, what it takes
   * and what it costs; the path to the binary is the node's own business, and
   * publishing it invites a caller to reason about it.
   */
  jobs: z.array(
    z.strictObject({
      name: z.string().min(1).max(64),
      label: z.string().min(1).max(200),
      parameters: z.array(NodeJobParameterSchema).max(8),
      limits: NodeJobLimitsSchema,
      resumable: z.boolean(),
    }),
  ),
});
export type NodeJobCatalog = z.infer<typeof NodeJobCatalogSchema>;

export const NodeJobArgumentsSchema = z.record(
  z.string().regex(/^[a-z][a-z0-9-]*$/),
  z.union([z.string().max(4_096), z.number(), z.boolean()]),
);

export const NodeJobPhaseSchema = z.strictObject({
  phase: z.enum(['accepted', 'started', 'finished', 'interrupted']),
  reason: z.string().min(1).max(1_024).nullable(),
  at: UtcInstantSchema,
});

export const NodeJobSchema = z.strictObject({
  schema: z.literal('node-job/v1'),
  jobId: z.uuid(),
  requestId: z.uuid(),
  /** The declared name. There is no field anywhere here holding a command. */
  name: z
    .string()
    .regex(/^[a-z][a-z0-9-]*$/)
    .max(64),
  arguments: NodeJobArgumentsSchema,
  /**
   * The exact invocation this record is about, without republishing it.
   *
   * `arguments` already says what the caller asked for; the resolved argv adds
   * only the command, which the catalog deliberately does not publish. The digest
   * still fences a resumption: a declaration edited between the accept and the
   * restart produces a different one, and a job resumed under a changed
   * declaration is a different job wearing an old id.
   */
  argvDigest: Sha256HexSchema,
  nodeId: z.string().min(1).max(128),
  /** Which boot accepted it, which is how a reboot becomes a fact rather than a guess. */
  bootId: z.string().min(1).max(128),
  status: z.enum([
    'accepted',
    'running',
    'succeeded',
    'failed',
    'cancelled',
    /** The node came back and this work did not; never absent, always with a reason. */
    'interrupted',
  ]),
  sequence: z.number().int().nonnegative(),
  phases: z.array(NodeJobPhaseSchema).max(64),
  cancelRequested: z.boolean(),
  outcome: z
    .strictObject({
      exitCode: z.number().int().nullable(),
      signal: z.string().min(1).max(32).nullable(),
      reason: z.string().min(1).max(1_024).nullable(),
    })
    .nullable(),
  createdAt: UtcInstantSchema,
  updatedAt: UtcInstantSchema,
});
export type NodeJob = z.infer<typeof NodeJobSchema>;

export const NodeJobFrameSchema = z.strictObject({
  schema: z.literal('node-job-frame/v1'),
  epoch: z.uuid(),
  sequence: z.number().int().nonnegative(),
  kind: z.enum(['snapshot', 'change', 'gap']),
  job: NodeJobSchema,
});

export const NodeJobStartOutcomeSchema = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('accepted'), job: NodeJobSchema }),
  /** The same request twice is the same job, never a second one. */
  z.strictObject({ status: z.literal('already-accepted'), job: NodeJobSchema }),
  z.strictObject({
    status: z.enum([
      'unknown-job',
      'invalid-arguments',
      'refused',
      'idempotency-conflict',
    ]),
    reason: z.string().min(1).max(1_024),
  }),
]);
export type NodeJobStartOutcome = z.infer<typeof NodeJobStartOutcomeSchema>;

/**
 * The argv this job runs with, or why the arguments do not fit its declaration.
 *
 * Nothing the caller sends becomes an argument that the declaration did not ask
 * for, and every argument is placed by the template rather than appended. A name
 * the declaration does not know is refused rather than ignored: ignoring it is how
 * a caller comes to believe a value was honoured.
 */
export function resolveNodeJobArgv(input: {
  job: DeclaredNodeJob;
  arguments: Record<string, string | number | boolean>;
}): { status: 'ok'; argv: string[] } | { status: 'invalid'; reason: string } {
  const byName = new Map(input.job.parameters.map((entry) => [entry.name, entry]));
  for (const name of Object.keys(input.arguments)) {
    if (!byName.has(name))
      return {
        status: 'invalid',
        reason: `${input.job.name} declares no parameter named ${name}`,
      };
  }
  const resolved = new Map<string, string>();
  for (const parameter of byName.values()) {
    const value = input.arguments[parameter.name];
    if (value === undefined) {
      if (parameter.required)
        return {
          status: 'invalid',
          reason: `${parameter.name} is required by ${input.job.name}`,
        };
      continue;
    }
    if (parameter.kind === 'boolean') {
      if (typeof value !== 'boolean')
        return { status: 'invalid', reason: `${parameter.name} must be a boolean` };
      resolved.set(parameter.name, value ? 'true' : 'false');
      continue;
    }
    if (parameter.kind === 'integer') {
      if (typeof value !== 'number' || !Number.isInteger(value))
        return { status: 'invalid', reason: `${parameter.name} must be an integer` };
      resolved.set(parameter.name, String(value));
      continue;
    }
    if (typeof value !== 'string')
      return { status: 'invalid', reason: `${parameter.name} must be a string` };
    if (value.length > parameter.maxLength)
      return {
        status: 'invalid',
        reason: `${parameter.name} is longer than the ${parameter.maxLength} characters it declares`,
      };
    if (parameter.kind === 'enum' && !(parameter.values ?? []).includes(value))
      return {
        status: 'invalid',
        reason: `${parameter.name} accepts ${(parameter.values ?? []).join(', ')}`,
      };
    if (parameter.kind === 'path') {
      /*
       * Normalised before it is compared, because `/srv/backups/../etc` is under
       * `/srv/backups` as a string and is not as a path. Compared against the root
       * plus a separator, so `/srv/backups-of-somebody-else` is not under
       * `/srv/backups` either — a prefix test without the separator is the second
       * half of the same mistake.
       */
      const normalised = path.resolve(value);
      const inside = (parameter.roots ?? []).some(
        (root) =>
          normalised === path.resolve(root) ||
          normalised.startsWith(`${path.resolve(root)}${path.sep}`),
      );
      if (!inside)
        return {
          status: 'invalid',
          reason: `${parameter.name} must be under ${(parameter.roots ?? []).join(' or ')}`,
        };
      resolved.set(parameter.name, normalised);
      continue;
    }
    resolved.set(parameter.name, value);
  }
  const argv: string[] = [];
  for (const argument of input.job.args) {
    const placeholder = /^\{([a-z][a-z0-9-]*)\}$/.exec(argument);
    if (placeholder?.[1] === undefined) {
      argv.push(argument);
      continue;
    }
    const value = resolved.get(placeholder[1]);
    /* An optional parameter nobody supplied contributes no argument at all. */
    if (value !== undefined) argv.push(value);
  }
  return { status: 'ok', argv };
}
