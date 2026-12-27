/*
 * Parser for the human summary that `bun test` writes to stderr.
 *
 * This module is the single boundary that inspects `bun test` stderr text: it strips ANSI
 * escape sequences, reads the final summary block (default or `--dots` output), and detects
 * `--shard=i/N: running M/K test file(s)` plus empty-suite notices so callers decide shard
 * verdicts structurally instead of matching foreign CLI prose elsewhere.
 *
 * Bun words the empty-suite notice two ways, chosen by whether it believes an AI agent runs it
 * (`AGENT=1`, or `CLAUDECODE` set without `AGENT`): `No tests found!` and `The following filters did
 * not match any test files:` for a person; `error: 0 test files matching … in --cwd="…"` and
 * `The following filters did not match any test files in --cwd="…":` for an agent. Both are the
 * same fact, so a run started by an agent and one started by a person reach the same verdict.
 */

import { stripVTControlCharacters } from 'node:util';

export interface ParsedBunTestSummary {
  readonly hasSummary: boolean;
  readonly noTestsFound: boolean;
  readonly pass: number;
  readonly fail: number;
  readonly skip: number;
  readonly todo: number;
  readonly errors: number;
  /** `expect()` calls; 0 when the summary has no such line. */
  readonly assertions: number;
  readonly filesRan: number | null;
  readonly totalFiles: number | null;
}

const SHARD_HEADER_PATTERN =
  /^--shard=\d+\/\d+:\s+running\s+\d+\/(\d+)\s+test\s+files?$/u;
const SUMMARY_RAN_PATTERN =
  /^Ran\s+\d+\s+tests?\s+across\s+(\d+)\s+files?\.(?:\s+\[[^\]]+\])?$/u;
const NO_TESTS_FOUND_PATTERN =
  /^(?:No tests found!|The following filters did not match any test files(?: in --cwd=".*")?:|error: 0 test files matching \S+ in --cwd=".*")$/u;

const PASS_PATTERN = /^(\d+)\s+pass$/u;
const FAIL_PATTERN = /^(\d+)\s+fail$/u;
const SKIP_PATTERN = /^(\d+)\s+skip$/u;
const TODO_PATTERN = /^(\d+)\s+todo$/u;
const ERROR_PATTERN = /^(\d+)\s+errors?$/u;
const ASSERTIONS_PATTERN = /^(\d+)\s+expect\(\)\s+calls?$/u;
const EXTRA_SUMMARY_LINE_PATTERN = /^\d+\s+(?:filtered\s+out|snapshots?\b.*)$/u;

/** Parse the last `bun test` summary block and shard header from stderr text. */
export function parseBunTestSummary(rawText: string): ParsedBunTestSummary {
  const lines = stripVTControlCharacters(rawText).split(/\r?\n/u);
  let totalFiles: number | null = null;
  let noTestsFound = false;
  let lastRanIndex = -1;
  let filesRan: number | null = null;

  for (let index = 0; index < lines.length; index += 1) {
    const trimmed = (lines[index] ?? '').trim();
    if (trimmed.length === 0) continue;
    const shardMatch = SHARD_HEADER_PATTERN.exec(trimmed);
    if (shardMatch?.[1] !== undefined) {
      totalFiles = Number(shardMatch[1]);
      continue;
    }
    if (NO_TESTS_FOUND_PATTERN.test(trimmed)) {
      noTestsFound = true;
      continue;
    }
    const ranMatch = SUMMARY_RAN_PATTERN.exec(trimmed);
    if (ranMatch?.[1] !== undefined) {
      lastRanIndex = index;
      filesRan = Number(ranMatch[1]);
    }
  }

  if (lastRanIndex === -1) {
    return {
      hasSummary: false,
      noTestsFound,
      pass: 0,
      fail: 0,
      skip: 0,
      todo: 0,
      errors: 0,
      assertions: 0,
      filesRan: null,
      totalFiles,
    };
  }

  let pass = 0;
  let fail = 0;
  let skip = 0;
  let todo = 0;
  let errors = 0;
  let assertions = 0;

  for (let index = lastRanIndex - 1; index >= 0; index -= 1) {
    const trimmed = (lines[index] ?? '').trim();
    if (trimmed.length === 0) break;
    const passMatch = PASS_PATTERN.exec(trimmed);
    if (passMatch?.[1] !== undefined) {
      pass = Number(passMatch[1]);
      continue;
    }
    const failMatch = FAIL_PATTERN.exec(trimmed);
    if (failMatch?.[1] !== undefined) {
      fail = Number(failMatch[1]);
      continue;
    }
    const skipMatch = SKIP_PATTERN.exec(trimmed);
    if (skipMatch?.[1] !== undefined) {
      skip = Number(skipMatch[1]);
      continue;
    }
    const todoMatch = TODO_PATTERN.exec(trimmed);
    if (todoMatch?.[1] !== undefined) {
      todo = Number(todoMatch[1]);
      continue;
    }
    const errorMatch = ERROR_PATTERN.exec(trimmed);
    if (errorMatch?.[1] !== undefined) {
      errors = Number(errorMatch[1]);
      continue;
    }
    const assertionsMatch = ASSERTIONS_PATTERN.exec(trimmed);
    if (assertionsMatch?.[1] !== undefined) {
      assertions = Number(assertionsMatch[1]);
      continue;
    }
    if (EXTRA_SUMMARY_LINE_PATTERN.test(trimmed)) continue;
    break;
  }

  return {
    hasSummary: true,
    noTestsFound,
    pass,
    fail,
    skip,
    todo,
    errors,
    assertions,
    filesRan,
    totalFiles,
  };
}

/** Return the last non-empty lines of `bun test` stderr with ANSI codes stripped for failure diagnostics. */
export function formatBunTestFailureTail(rawText: string, maxLines = 20): string {
  const nonEmpty = stripVTControlCharacters(rawText)
    .split(/\r?\n/u)
    .map((line) => line.trimEnd())
    .filter((line) => line.trim().length > 0);
  if (nonEmpty.length === 0) return '';
  return nonEmpty.slice(-maxLines).join('\n');
}
