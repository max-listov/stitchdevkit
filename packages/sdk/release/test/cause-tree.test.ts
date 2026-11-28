import { describe, expect, test } from 'bun:test';
import {
  candidateProofFailed,
  NodeUpdateCandidateProofFailed,
} from '../src/node/update/install-terminal.ts';
import { describeRunWorkloadFailure } from '../src/run/workload/errors.ts';
import { causeTree } from '../src/terminal/cause-tree.ts';
import { describeFailure } from '../src/terminal/failure-text.ts';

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
});

describe('the readers of a failure agree on the tree', () => {
  const failure = new Error('outer', {
    cause: new AggregateError(
      [new Error('first'), Object.assign(new Error('second'), { code: 'EACCES' })],
      'parallel',
    ),
  });

  test('the operator line follows the tree to its depth bound', () => {
    expect(describeFailure(failure)).toBe('outer <- parallel <- first <- second');
    const long = new Error('1', {
      cause: new Error('2', {
        cause: new Error('3', { cause: new Error('4', { cause: new Error('5') }) }),
      }),
    });
    expect(describeFailure(long)).toBe('1 <- 2 <- 3 <- 4');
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
