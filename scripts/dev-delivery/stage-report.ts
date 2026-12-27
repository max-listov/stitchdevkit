import type { NodeSurfaceApply } from '../../packages/sdk/release/src/node/update/apply.ts';

type OnStage = NonNullable<Parameters<NodeSurfaceApply>[0]['onStage']>;

/** What a delivery is doing while it stands in a stage, in the words of the person who waits for it. */
const STAGE_WORDS: Partial<Record<Parameters<OnStage>[0], string>> = {
  compile: 'the package and its dependencies',
  install: 'the command, its services and the proof that they answer',
};

const SAY_AGAIN_MS = 15_000;

/**
 * The lines of a delivery that works: each stage as it begins and ends, and every fifteen seconds that
 * it still goes on. The two stages take minutes on a loaded machine, and a delivery that said nothing
 * for fifty seconds was stopped by hand in the middle of the switch.
 */
export function deliveryStages(
  report: (line: string) => void,
  sayAgainMs = SAY_AGAIN_MS,
): { onStage: OnStage; stop: () => void } {
  let timer: ReturnType<typeof setInterval> | undefined;
  let began = 0;
  const stop = (): void => clearInterval(timer);
  const seconds = (): string => `${Math.round((performance.now() - began) / 1_000)} s`;
  return {
    stop,
    onStage: (stage, state) => {
      stop();
      const words = STAGE_WORDS[stage];
      const name = words === undefined ? stage : `${stage}: ${words}`;
      if (state === 'completed') {
        report(`→ ${stage}: ended after ${seconds()}`);
        return;
      }
      began = performance.now();
      report(`→ ${name}`);
      timer = setInterval(
        () => report(`→ ${stage}: still going, ${seconds()}`),
        sayAgainMs,
      );
    },
  };
}
