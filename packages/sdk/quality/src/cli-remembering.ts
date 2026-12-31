import { z } from 'zod';
import type { CheckMemory } from './check-memory.ts';
import type { CliContext } from './cli-context.ts';

/**
 * A step that follows imports and configurations through the tree and what is installed and generated in it,
 * answered from the memory while nothing there is another: what it said when it passed is said again. A step that failed or warned is always run.
 */
export async function remembering(
  inner: CliContext,
  memory: CheckMemory | null,
  step: string,
  run: (inner: CliContext) => Promise<number>,
): Promise<number> {
  const question = memory && (await memory.everything());
  if (memory === null || question === null) return run(inner);
  const before = await memory.answer(step, question, z.array(z.string()));
  if (before !== null) {
    for (const line of before.value) inner.out(line);
    return 0;
  }
  const said: string[] = [];
  let warned = false;
  const code = await run({
    ...inner,
    out: (line) => {
      said.push(line);
      inner.out(line);
    },
    err: (line) => {
      warned = true;
      inner.err(line);
    },
  });
  if (code === 0 && !warned && (await memory.isUnchanged('generated')))
    await memory.keepAnswer(step, question, said);
  return code;
}
