import { readdir } from 'node:fs/promises';

/*
 * What every reader of Linux's process table shares: which directories are
 * processes, and how `/proc/<pid>/stat` is cut. Descriptor walking is the dist
 * `process-descriptors` module: each reader asks different questions of a refused
 * descriptor (writer inspection must fail on a process it may not open, listener
 * classification may skip it) and reads the state that module returns.
 */

const PROCESS_DIRECTORY = /^\d+$/;

/** Field positions after the command name: `state ppid pgrp session ... starttime`. */
const STAT_PROCESS_GROUP_FIELD = 2;
const STAT_START_TIME_FIELD = 19;

/** The pids of every process this reader can see, as directory names. */
export async function listProcessIds(): Promise<string[]> {
  return (await readdir('/proc')).filter((entry) => PROCESS_DIRECTORY.test(entry));
}

/**
 * The fields of a `/proc/<pid>/stat` record that follow the command name. The name
 * is the one field that may hold spaces and parentheses, so the cut is made after
 * its last closing parenthesis.
 */
function statFieldsAfterName(record: string): string[] {
  return record.slice(record.lastIndexOf(')') + 2).split(' ');
}

/** The kernel's start time of the process in clock ticks since boot, or `undefined` when the record has none. */
export function procStatStartTime(record: string): string | undefined {
  return statFieldsAfterName(record)[STAT_START_TIME_FIELD];
}

/** The process has exited and only its record waits to be reaped (`Z` zombie, `X` dead). */
export function procStatExited(record: string): boolean {
  const state = statFieldsAfterName(record)[0];
  return state === 'Z' || state === 'X';
}

/** The process group of the process, or `undefined` when the record has none. */
export function procStatProcessGroup(record: string): string | undefined {
  return statFieldsAfterName(record)[STAT_PROCESS_GROUP_FIELD];
}
