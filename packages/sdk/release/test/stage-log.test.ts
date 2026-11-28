import { afterEach, describe, expect, test } from 'bun:test';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { runStageCommand, STAGE_COMMAND_CEILING_MS } from '../src/engine/command.ts';
import {
  activateStageLog,
  deactivateStageLog,
  StageLog,
} from '../src/engine/stage-log.ts';
import { StageLogEntrySchema } from '../src/release/log-artifact-contract.ts';

afterEach(async () => {
  deactivateStageLog();
});
const tempRoot = temporaryRoots();

async function readEntries(filePath: string) {
  const lines = (await readFile(filePath, 'utf8')).trim().split('\n');
  return lines.map((line) => StageLogEntrySchema.parse(JSON.parse(line)));
}

describe('release stage log', () => {
  test('appends redacted JSONL entries and never leaks a secret', async () => {
    const root = await tempRoot('devkit-stage-log-');
    const logPath = path.join(root, 'attempt.log.jsonl');
    const log = new StageLog(logPath, [
      's3cret-value',
      'postgres://example-user:example-password@host/db',
    ]);

    log.stageStarted('prepare', 'Prepare candidate sources', 1);
    const commandId = log.commandStarted('bun install');
    log.output(
      commandId,
      'connecting with postgres://example-user:example-password@host/db and token s3cret-value\n',
    );
    log.commandFinished(commandId, 0);
    log.stageFinished('prepare', 1234);
    await log.flush();

    const entries = await readEntries(logPath);
    expect(entries.map((entry) => entry.type)).toEqual([
      'stage-start',
      'command-start',
      'output',
      'command-finish',
      'stage-finish',
    ]);
    const raw = await readFile(logPath, 'utf8');
    expect(raw).not.toContain('s3cret-value');
    expect(raw).not.toContain('postgres://example-user:example-password@host/db');
    expect(entries[2]?.text).toBe('connecting with [redacted] and token [redacted]');
    expect(entries[2]?.hidden).toBeTrue();
    expect(entries[0]?.hidden).toBeFalse();
  });

  test('measures command durations and names the slowest, redacted', async () => {
    const root = await tempRoot('devkit-stage-log-');
    const log = new StageLog(path.join(root, 'l.jsonl'), ['s3cret-value']);

    log.stageStarted('prepare', 'Prepare', 1);
    const slowId = log.commandStarted('bun install --token s3cret-value');
    // sleeps: commands that take measurable time, so the log records distinct durations.
    await Bun.sleep(30);
    log.commandFinished(slowId, 0);
    // sleeps: commands that take measurable time, so the log records distinct durations.
    await Bun.sleep(30);
    const fastId = log.commandStarted('bun run fast');
    log.commandFinished(fastId, 0);
    log.stageFinished('prepare', 0);
    await log.flush();
    const slowest = log.slowestCommands(1);
    expect(slowest).toHaveLength(1);
    expect(slowest[0]?.command).toBe('bun install --token [redacted]');
    expect(slowest[0]?.stage).toBe('prepare');
    expect(slowest[0]?.durationMs).toBeGreaterThanOrEqual(25);
    expect(slowest[0]?.exitCode).toBe(0);
    expect(slowest[0]?.startedAt).toBeString();
    expect(slowest[0]?.finishedAt).toBeString();
  });

  test('redacts a secret split across two stream chunks', async () => {
    const root = await tempRoot('devkit-stage-log-');
    const logPath = path.join(root, 'attempt.log.jsonl');
    const log = new StageLog(logPath, ['s3cret-value']);

    log.stageStarted('build', 'Build', 1);
    const commandId = log.commandStarted('bun run build');
    log.output(commandId, 'token=s3cr');
    log.output(commandId, 'et-value done\ntrailing');
    log.commandFinished(commandId, 0);
    await log.flush();

    const raw = await readFile(logPath, 'utf8');
    expect(raw).not.toContain('s3cret-value');
    const entries = await readEntries(logPath);
    const outputs = entries.filter((entry) => entry.type === 'output');
    expect(outputs[0]?.text).toBe('token=[redacted] done');
    /* The unterminated remainder survives, flushed as its own entry. */
    expect(outputs[1]?.text).toBe('trailing');
  });

  test('tracks concurrent command spans and keeps their output independent', async () => {
    const root = await tempRoot('devkit-stage-log-');
    const logPath = path.join(root, 'attempt.log.jsonl');
    const log = new StageLog(logPath, ['left-secret', 'right-secret']);
    activateStageLog(log);
    log.stageStarted('build', 'Build', 1);

    await Promise.all([
      runStageCommand({
        command: 'bun',
        args: [
          '-e',
          "process.stdout.write('left=left-'); await Bun.sleep(35); console.log('secret done')",
        ],
        cwd: root,
        descendants: 'terminate-after-leader',
        output: 'operator',
        timeoutMs: STAGE_COMMAND_CEILING_MS,
      }),
      runStageCommand({
        command: 'bun',
        args: [
          '-e',
          "process.stdout.write('right=right-'); await Bun.sleep(10); console.log('secret done')",
        ],
        cwd: root,
        descendants: 'terminate-after-leader',
        output: 'operator',
        timeoutMs: STAGE_COMMAND_CEILING_MS,
      }),
    ]);
    log.stageFinished('build', 0);
    deactivateStageLog();
    await log.flush();

    const entries = await readEntries(logPath);
    const starts = entries.filter((entry) => entry.type === 'command-start');
    const finishes = entries.filter((entry) => entry.type === 'command-finish');
    const outputs = entries.filter((entry) => entry.type === 'output');
    expect(starts).toHaveLength(2);
    expect(finishes).toHaveLength(2);
    expect(outputs).toHaveLength(2);

    for (const start of starts) {
      expect(start.commandId).toBeString();
      const finish = finishes.find((entry) => entry.commandId === start.commandId);
      const output = outputs.find((entry) => entry.commandId === start.commandId);
      expect(finish?.text).toBe(start.text);
      expect(finish?.durationMs).toBeGreaterThanOrEqual(0);
      expect(output?.text).toContain('[redacted] done');
    }
    expect(log.slowestCommands()).toHaveLength(2);
    expect(await readFile(logPath, 'utf8')).not.toMatch(/left-secret|right-secret/);
  });

  test('keeps stage boundaries closed until every command span finishes', async () => {
    const root = await tempRoot('devkit-stage-log-');
    const log = new StageLog(path.join(root, 'l.jsonl'), []);
    log.stageStarted('build', 'Build', 1);
    const leftId = log.commandStarted('bun run build:left');
    const rightId = log.commandStarted('bun run build:right');

    expect(() => log.stageFinished('build', 0)).toThrow(
      'Stage finished while command is running',
    );
    log.commandFinished(rightId, 0);
    expect(() => log.stageFinished('build', 0)).toThrow(
      'Stage finished while command is running: bun run build:left',
    );
    log.commandFinished(leftId, 0);
    expect(() => log.commandFinished(leftId, 0)).toThrow(
      `Stage log command lifecycle mismatch: ${leftId}`,
    );
    expect(() => log.stageFinished('build', 0)).not.toThrow();
    await log.flush();
  });

  test('an active log tees command output without changing command semantics', async () => {
    const root = await tempRoot('devkit-stage-log-');
    const logPath = path.join(root, 'attempt.log.jsonl');
    const log = new StageLog(logPath, ['classified']);
    activateStageLog(log);
    log.stageStarted('build', 'Build', 1);

    await runStageCommand({
      command: 'bun',
      args: ['-e', "console.log('built with classified inside')"],
      cwd: root,
      descendants: 'terminate-after-leader',
      output: 'operator',
      timeoutMs: STAGE_COMMAND_CEILING_MS,
    });
    await expect(
      runStageCommand({
        command: 'bun',
        args: ['-e', 'process.exit(3)'],
        cwd: root,
        descendants: 'terminate-after-leader',
        output: 'operator',
        timeoutMs: STAGE_COMMAND_CEILING_MS,
      }),
    ).rejects.toThrow('Command failed (3)');
    deactivateStageLog();
    await log.flush();

    const entries = await readEntries(logPath);
    const output = entries.find((entry) => entry.type === 'output');
    expect(output?.text).toContain('built with [redacted] inside');
    expect(entries.some((entry) => entry.type === 'failure')).toBeTrue();
    expect(entries.filter((entry) => entry.type === 'command-start')).toHaveLength(2);
    expect(entries.filter((entry) => entry.type === 'command-finish')).toHaveLength(2);
  });
});
