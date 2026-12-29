import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import {
  ambientEnvironmentWithoutInspector,
  commandText,
  runFiniteCommand,
} from '../../src/command.ts';
import { withRunScratch } from '../../src/run-scratch.ts';
import { documentLinks, withoutLinksTo } from './document-media/mentions.ts';
import type { StampEnvironment } from './document-stamp-zone.ts';

/*
 * A document may name a number that a program reads again while it is shown: `[4/14](live:task/shop/web/totals)`.
 * The words in the brackets are the last known value. StitchMux knows the names; DevKit asks it, and never
 * decides by itself that a name is right.
 */

export const LIVE_SCHEME = 'live:';
const PROGRAM = 'stitchmux';
const ANSWER_TIMEOUT_MS = 15_000;
const ANSWER_BYTES = 4 * 1024 * 1024;

/** What `stitchmux live keep --json` says of each number; what else it says is its own. */
const KeptNumbersSchema = z.object({
  values: z.array(
    z.object({
      name: z.string(),
      value: z.string().nullable(),
      why: z.string().nullable(),
    }),
  ),
});

type Answer<Value> = { readonly said: Value } | { readonly silent: string };

/** Asks the program that knows the names. A program that is absent or older says nothing, and why is told. */
export async function askLiveNumbers<Value>(
  command: 'check' | 'keep',
  files: readonly string[],
  schema: z.ZodType<Value>,
  environment: StampEnvironment,
): Promise<Answer<Value>> {
  const around = environment ?? Bun.env;
  const program = Bun.which(PROGRAM, { PATH: around.PATH ?? '' });
  if (program === null) return { silent: `${PROGRAM} is not installed here` };
  const asked = `${PROGRAM} live ${command}`;
  try {
    const outcome = await runFiniteCommand({
      argv: [program, 'live', command, ...files, '--json'],
      /* A question of DevKit's own is no step of the agent that ran the command. */
      environment: ambientEnvironmentWithoutInspector(
        { STITCHKIT_STEPS: undefined },
        around,
      ),
      stdin: new Uint8Array(),
      descendants: 'terminate-after-leader',
      output: { capture: { maxBytes: ANSWER_BYTES } },
      timeoutMs: ANSWER_TIMEOUT_MS,
    });
    const text = commandText(outcome, 'stdout', { trim: true, invalid: 'replace' });
    const said = text.startsWith('{') ? schema.safeParse(JSON.parse(text)) : null;
    if (said?.success) return { said: said.data };
    return {
      silent: `\`${asked}\` gave no answer that can be read (it ended with ${outcome.exitCode ?? outcome.signal}); a later ${PROGRAM} has it`,
    };
  } catch (error) {
    return {
      silent: `\`${asked}\` failed: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

/** One live number of a document. */
export interface LiveNumber {
  readonly name: string;
  readonly line: number;
}

/** The live numbers of a document; one inside code is an example of how they are written. */
export function liveNumbers(markdown: string): LiveNumber[] {
  if (!markdown.includes(LIVE_SCHEME)) return [];
  return documentLinks(markdown).flatMap(({ target, line }) =>
    target.startsWith(LIVE_SCHEME)
      ? [{ name: target.slice(LIVE_SCHEME.length), line }]
      : [],
  );
}

/** What closing a document did with its live numbers. */
export interface KeptLiveNumbers {
  readonly count: number;
  /** Which of them have the words of the document and not those of now, and why; `null` when all were read. */
  readonly notRead: string | null;
}

/**
 * The text of a document that is closed: each live number is what it is now, in plain words and without its link.
 *
 * The program writes into a copy, so a document is changed by its own writer alone. What nobody could read keeps
 * the words of the document. A document without live numbers comes back as it is, and `kept` is `null`.
 */
export async function withLiveNumbersKept(
  markdown: string,
  environment: StampEnvironment,
): Promise<{ readonly source: string; readonly kept: KeptLiveNumbers | null }> {
  const count = liveNumbers(markdown).length;
  if (count === 0) return { source: markdown, kept: null };
  return withRunScratch({ prefix: 'devkit-live-numbers' }, async ({ root }) => {
    const copy = path.join(root, 'document.md');
    await writeFile(copy, markdown);
    const answer = await askLiveNumbers('keep', [copy], KeptNumbersSchema, environment);
    if ('silent' in answer)
      return {
        source: withoutLinksTo(markdown, LIVE_SCHEME),
        kept: { count, notRead: answer.silent },
      };
    const unread = answer.said.values.filter(({ value }) => value === null);
    return {
      source: withoutLinksTo(await readFile(copy, 'utf8'), LIVE_SCHEME),
      kept: {
        count,
        notRead:
          unread.length === 0
            ? null
            : unread.map(({ name, why }) => `${name}: ${why ?? 'no reason'}`).join('; '),
      },
    };
  });
}

export const describeKeptNumbers = ({ count, notRead }: KeptLiveNumbers): string =>
  notRead === null
    ? `live numbers written as words: ${count}`
    : `live numbers written as words: ${count}; not read, so the words of the document stay — ${notRead}`;
