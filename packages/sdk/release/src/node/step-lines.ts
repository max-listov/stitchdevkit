import type { RunProgressSession } from '../../../src/run-progress.ts';
import type { CountedProgress } from './counted-progress.ts';

/*
 * What the lines of one program say of its steps. Most count: a step is done when the count reaches it. A
 * program that does several at once, or takes more on while it runs, names the step in the line instead.
 */

/** What is kept of a line that does not end. */
const LINE_CHARACTERS = 65_536;
/** The most steps a program may take on beside the declared ones. */
const MOST_JOINED_STEPS = 500;

type Channel = 'stdout' | 'stderr';

/** The lines of both channels, without colours; a bar redrawn with a carriage return is a line each time. */
function createLineReader(read: (line: string) => void) {
  const channels = {
    stdout: { decoder: new TextDecoder(), rest: '' },
    stderr: { decoder: new TextDecoder(), rest: '' },
  };
  return {
    write: (bytes: Uint8Array, name: Channel): void => {
      const channel = channels[name];
      const text = channel.rest + channel.decoder.decode(bytes, { stream: true });
      const lines = text.split(/[\r\n]+/u);
      channel.rest = (lines.pop() ?? '').slice(-LINE_CHARACTERS);
      for (const line of lines) read(Bun.stripANSI(line));
    },
    /** The program ended: a last line without its end is a line. */
    end: (): void => {
      for (const channel of Object.values(channels)) read(Bun.stripANSI(channel.rest));
    },
  };
}

/** The steps of a running program, told to the record of its run as its lines come. */
export interface StepLines {
  write: (bytes: Uint8Array, channel: Channel) => void;
  /** The program ended well: what its last lines say is told, and everything when no line counts. */
  end: () => Promise<void>;
  standing: () => { done: number; total: number; failed: readonly string[] };
  /** The run failed: what became of the steps it did not finish, and which one to blame. */
  fail: () => Promise<string | null>;
}

const stepNamed = (found: RegExpExecArray | null): string | undefined =>
  found?.groups?.step?.slice(0, 200);

/** Steps that are done in their order, by a count. */
function countedSteps(progress: CountedProgress, session: RunProgressSession): StepLines {
  const { steps, total, match } = progress;
  const failed = new Set<string>();
  let done = 0;
  let at = 0;
  let telling: Promise<void> = Promise.resolve();
  const tell = async (): Promise<void> => {
    for (
      let step = steps[at];
      step !== undefined && step.upTo <= done;
      step = steps[at]
    ) {
      await session.finishStep(step.name, failed.has(step.name) ? 'failed' : 'passed');
      at += 1;
      const next = steps[at];
      if (next !== undefined) await session.startStep(next.name);
    }
  };
  const reached = (now: number): void => {
    done = now;
    telling = telling.then(tell);
  };
  const reader = createLineReader((line) => {
    /* Before the count: a line that ends a step and calls it failed is about the step it ends. */
    if (progress.failed?.test(line)) {
      const step = steps.find(({ upTo }) => upTo > done);
      if (step !== undefined) failed.add(step.name);
    }
    const found = match?.exec(line);
    if (!found) return;
    const said = found[1] === undefined ? done + 1 : Number(found[1]);
    if (Number.isFinite(said) && said > done) reached(said);
  });
  return {
    write: reader.write,
    end: async () => {
      reader.end();
      if (match === null) reached(total);
      await telling;
    },
    standing: () => ({ done, total, failed: [...failed] }),
    fail: async () => {
      await telling;
      const cut = steps[at]?.name ?? null;
      const [first = cut] = failed;
      /* With another step to blame, the one the program ended in is only one it did not do. */
      if (cut !== null)
        await session.finishStep(
          cut,
          failed.size === 0 || failed.has(cut) ? 'failed' : 'skipped',
        );
      return first;
    },
  };
}

/** Steps that are done in any order, each by a line that names it; one nobody declared is taken on. */
function namedSteps(progress: CountedProgress, session: RunProgressSession): StepLines {
  const { match } = progress;
  const names = progress.steps.map(({ name }) => name);
  const known = new Set(names);
  const failed = new Set<string>();
  const done = new Set<string>();
  let telling: Promise<void> = Promise.resolve();
  const tell = (what: () => Promise<void>): void => {
    telling = telling.then(what);
  };
  const joins = (name: string): boolean => {
    if (known.has(name)) return true;
    if (known.size >= names.length + MOST_JOINED_STEPS) return false;
    known.add(name);
    tell(() => session.addStep(name));
    return true;
  };
  const current = (): string | undefined => names.find((name) => !done.has(name));
  const reader = createLineReader((line) => {
    const failing = progress.failed?.exec(line);
    if (failing) {
      const name = stepNamed(failing) ?? current();
      if (name !== undefined && joins(name)) failed.add(name);
    }
    const name = stepNamed(match?.exec(line) ?? null);
    if (name === undefined || done.has(name) || !joins(name)) return;
    done.add(name);
    const status = failed.has(name) ? 'failed' : 'passed';
    const next = current();
    tell(async () => {
      await session.finishStep(name, status);
      if (next !== undefined) await session.startStep(next);
    });
  });
  return {
    write: reader.write,
    end: async () => {
      reader.end();
      await telling;
    },
    standing: () => ({ done: done.size, total: known.size, failed: [...failed] }),
    fail: async () => {
      await telling;
      for (const name of known)
        if (!done.has(name))
          await session.finishStep(name, failed.has(name) ? 'failed' : 'skipped');
      return [...failed][0] ?? null;
    },
  };
}

/** Counts the lines of one channel or of both. */
export function stepLines(
  progress: CountedProgress,
  session: RunProgressSession,
): StepLines {
  return progress.byName
    ? namedSteps(progress, session)
    : countedSteps(progress, session);
}
