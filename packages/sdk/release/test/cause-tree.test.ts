import { describe, expect, test } from 'bun:test';
import {
  candidateProofFailed,
  NodeUpdateCandidateProofFailed,
} from '../src/node/update/install-terminal.ts';
import { describeRunWorkloadFailure } from '../src/run/workload/errors.ts';
import { causeTree } from '../src/terminal/cause-tree.ts';
import {
  describeFailure,
  FAILURE_TEXT_MAX_LENGTH,
} from '../src/terminal/failure-text.ts';

const messages = (error: unknown, maxDepth?: number) =>
  [...causeTree(error, maxDepth)].map((value) =>
    value instanceof Error ? value.message : String(value),
  );

describe('one walk over a failure', () => {
  test("visits the root, an aggregate's members, then the cause, each once", () => {
    const shared = new Error('shared');
    const failure = new AggregateError(
      [
        new Error('member one', { cause: shared }),
        new Error('member two', { cause: shared }),
      ],
      'wrapper',
      { cause: new Error('cause') },
    );
    expect(messages(failure)).toEqual([
      'wrapper',
      'member one',
      'shared',
      'member two',
      'cause',
    ]);
  });

  test('a cycle terminates', () => {
    const outer = new Error('outer');
    const inner = new Error('inner', { cause: outer });
    outer.cause = inner;
    expect(messages(outer)).toEqual(['outer', 'inner']);
  });

  test('depth counts levels below the root, and an undefined cause is no branch', () => {
    const deep = new Error('a', { cause: new Error('b', { cause: new Error('c') }) });
    expect(messages(deep, 0)).toEqual(['a']);
    expect(messages(deep, 1)).toEqual(['a', 'b']);
    expect(messages(deep, 5)).toEqual(['a', 'b', 'c']);
    expect(messages(new Error('lone'))).toEqual(['lone']);
  });

  test('non-error values are values, and null is not skipped', () => {
    expect(messages(new Error('x', { cause: null }))).toEqual(['x', 'null']);
    expect(messages('plain')).toEqual(['plain']);
  });

  test('a chain far deeper than the call stack is walked whole, root to tail', () => {
    /* A walk that recursed per level (`yield*` into itself) overflows the stack here. */
    const depth = 100_000;
    let chain = new Error('0');
    for (let level = 1; level < depth; level += 1)
      chain = new Error(String(level), { cause: chain });
    const walked = messages(chain);
    expect(walked).toHaveLength(depth);
    expect(walked[0]).toBe(String(depth - 1));
    expect(walked[depth - 1]).toBe('0');
  });
});

describe('the readers of a failure agree on the tree', () => {
  const failure = new Error('outer', {
    cause: new AggregateError(
      [new Error('first'), Object.assign(new Error('second'), { code: 'EACCES' })],
      'parallel',
    ),
  });

  test('the operator line follows the tree to its depth bound, keeps the root and says what it left out', () => {
    expect(describeFailure(failure)).toBe('outer <- parallel <- first <- second');
    const chain = (depth: number, root = String(depth)) => {
      let error = new Error(root);
      for (let level = depth - 1; level >= 1; level -= 1)
        error = new Error(String(level), { cause: error });
      return error;
    };
    /* One level past the bound is shown whole: naming "one more" would be longer than it. */
    expect(describeFailure(chain(5))).toBe('1 <- 2 <- 3 <- 4 <- 5');
    expect(describeFailure(chain(8, 'connect ECONNREFUSED 127.0.0.1:4873'))).toBe(
      '1 <- 2 <- 3 <- 4 <- (3 deeper causes not shown) <- connect ECONNREFUSED 127.0.0.1:4873',
    );
    /* Past any wrapper depth the root is still the real one, and the count is every level passed. */
    expect(describeFailure(chain(100, 'the root'))).toBe(
      '1 <- 2 <- 3 <- 4 <- (95 deeper causes not shown) <- the root',
    );
    /* A chain past the walk bound says the walk stopped, instead of naming a level as the root. */
    expect(describeFailure(chain(20_000, 'the root'))).toBe(
      '1 <- 2 <- 3 <- 4 <- (more than 9995 deeper causes not shown: the walk stopped after 10000) <- 10000',
    );
    const cyclic = new Error('a');
    cyclic.cause = new Error('b', { cause: cyclic });
    expect(describeFailure(cyclic)).toBe('a <- b');
    /* A line past its length bound is cut in the middle, and the root keeps its place at the end. */
    const wordy = new Error('w'.repeat(3_000), { cause: new Error('the root') });
    const line = describeFailure(wordy);
    expect(line.length).toBeLessThanOrEqual(FAILURE_TEXT_MAX_LENGTH);
    expect(line).toEndWith(' <- … <- the root');
  });

  test('the process receipt names native codes and nested members', () => {
    expect(describeRunWorkloadFailure(failure)).toBe(
      'outer\nparallel\nfirst\nsecond [EACCES]',
    );
  });

  test('the candidate proof is found wherever it is nested', () => {
    expect(candidateProofFailed(failure)).toBe(false);
    const proof = new NodeUpdateCandidateProofFailed(new Error('boom'));
    expect(candidateProofFailed(new Error('x', { cause: proof }))).toBe(true);
    expect(
      candidateProofFailed(
        new Error('x', { cause: new AggregateError([new Error('y'), proof]) }),
      ),
    ).toBe(true);
    const cyclic = new Error('c');
    cyclic.cause = cyclic;
    expect(candidateProofFailed(cyclic)).toBe(false);
  });
});
