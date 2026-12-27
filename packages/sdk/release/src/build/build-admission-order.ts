import type { ReleaseCommand } from '../contract/command-schema.ts';
import type { BuildResourcePolicy } from './build-resource-contract.ts';

/**
 * A build's turn in its wave: it asks its class for a slot after `after` settles, and says
 * `admitted` once it holds one, waits for one or has ended. Calling `admitted` again does nothing.
 */
export interface BuildAdmissionTurn {
  after: Promise<void>;
  admitted: () => void;
}

/** One build of a wave in the order it is admitted, with what decided the order. */
export interface OrderedBuild {
  command: ReleaseCommand;
  /** The class whose slots it waits for; null when the node declares no build classes. */
  className: string | null;
  /** The memory it declares, its own narrowed limit or its class's; null when neither is known. */
  memoryMb: number | null;
  turn: BuildAdmissionTurn;
}

const commandText = (command: ReleaseCommand) =>
  [command.executable, ...command.args].join(' ');

/**
 * The order the builds of one wave ask for their slots, and the turn each one waits for.
 *
 * Builds of one wave have no dependency between them, so they all start together, and on a
 * class with one slot whichever guard took the lock first went first. That was a race, not a
 * decision: a release that built a 12-second backend and a 203-second frontend took 203 s more
 * when the frontend won it. So the build that declares less memory asks first: the declaration
 * is known before anything runs, and in the case measured the smaller build was the shorter one
 * by far (2048 MiB declared, 12 s, against 8192 MiB, 203 s).
 * Equal memory falls back to the command text, so the order is the same on every run.
 * A build asks only once the one before it in its class holds a slot, waits for one or has ended.
 * A build of another class does not wait for it, and slots that hold both still run both. When
 * another release holds the slot, the wave's builds queue together and the first to take the
 * freed lock goes, as before; holding them back would make each wait its own full window before
 * the next one began, and a wave of N refused only after N windows.
 */
export function orderWaveAdmission(
  batch: readonly ReleaseCommand[],
  policy: BuildResourcePolicy | null,
): OrderedBuild[] {
  const ranked = batch
    .map((command, index) => {
      const className = policy
        ? (command.buildResourceClass ?? policy.defaultClass)
        : null;
      const memoryMb =
        command.buildResourceLimits?.memoryMb ??
        (className === null ? undefined : policy?.classes[className]?.memoryMb) ??
        null;
      return { command, index, className, memoryMb };
    })
    .sort(
      (left, right) =>
        (left.memoryMb ?? Number.POSITIVE_INFINITY) -
          (right.memoryMb ?? Number.POSITIVE_INFINITY) ||
        commandText(left.command).localeCompare(commandText(right.command)) ||
        left.index - right.index,
    );
  const last = new Map<string, Promise<void>>();
  return ranked.map(({ command, className, memoryMb }) => {
    const { promise, resolve } = Promise.withResolvers<void>();
    const after =
      className === null ? Promise.resolve() : (last.get(className) ?? Promise.resolve());
    if (className !== null) last.set(className, promise);
    return { command, className, memoryMb, turn: { after, admitted: () => resolve() } };
  });
}

/** The line a wave of more than one build says before it starts, when the node queues builds. */
export function describeWaveAdmission(builds: readonly OrderedBuild[]): string | null {
  if (builds.length < 2 || builds.every((build) => build.className === null)) return null;
  return `→ build order: ${builds
    .map(
      (build) =>
        `${commandText(build.command)} (${build.memoryMb === null ? 'no declared memory' : `${build.memoryMb} MiB`}${build.className === null ? '' : `, class ${build.className}`})`,
    )
    .join(
      ', then ',
    )}; a build asks for its slot once the one before it in its class holds or waits for one`;
}
