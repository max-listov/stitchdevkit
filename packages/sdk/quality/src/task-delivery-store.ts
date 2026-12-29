import { mkdir, readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { writeFileExactMode } from '../../src/exact-mode-file.ts';
import { lstatOrNull, orNullWhenAbsent } from '../../src/fs-presence.ts';
import { parseJsonOrNull } from '../../src/json-text.ts';
import { publishDocument, withDocumentLock } from './document-lock.ts';
import { documentPassportAt } from './document-passport.ts';
import { declaredRepositoryPolicy } from './passport-policy.ts';
import {
  type TaskDelivered,
  type TaskDelivery,
  TaskDeliverySchema,
  taskDelivery,
} from './task-delivery.ts';
import { type FoundTask, projectTasks, taskHome } from './task-find.ts';

/** Where the deliveries of a project lie in the checkout that has its tasks: one file for a product on a machine. */
const DELIVERIES_DIRECTORY = 'docs/deliveries';

export interface ReadDeliveries {
  readonly deliveries: readonly TaskDelivery[];
  /** Files this version cannot read, by name. */
  readonly unreadable: readonly string[];
}

/** What is installed, as the installers of the project said it, in the checkout `root`. */
export async function readTaskDeliveries(root: string): Promise<ReadDeliveries> {
  const directory = path.join(root, DELIVERIES_DIRECTORY);
  const files = (await orNullWhenAbsent(() => readdir(directory))) ?? [];
  const deliveries: TaskDelivery[] = [];
  const unreadable: string[] = [];
  for (const name of files.filter((file) => file.endsWith('.json')).sort()) {
    const text = await readFile(path.join(directory, name), 'utf8');
    const read = TaskDeliverySchema.safeParse(parseJsonOrNull(text));
    if (read.success) deliveries.push(read.data);
    else unreadable.push(name);
  }
  return { deliveries, unreadable };
}

/** Keep what an installer said, in place of what it said of the same product and machine before. */
export async function writeTaskDelivery(
  cwd: string,
  said: string,
): Promise<TaskDelivery> {
  const read = TaskDeliverySchema.safeParse(parseJsonOrNull(said));
  if (!read.success)
    throw new Error(`task-delivery-invalid: ${z.prettifyError(read.error)}`);
  const delivery = read.data;
  const root = await taskHome(cwd);
  const governing = await documentPassportAt(path.join(root, 'task.md'));
  /* It names a machine of somebody, and a public repository names none. */
  const policy =
    governing === null ? undefined : declaredRepositoryPolicy(governing.passport);
  if (policy === 'public-source' || policy === 'client-source')
    throw new Error(
      `task-delivery-not-private: ${root} is ${policy}, and a delivery names a machine; keep it in the private working checkout of the project`,
    );
  const file = path.join(
    root,
    DELIVERIES_DIRECTORY,
    `${delivery.product}.${delivery.machine}.json`,
  );
  await mkdir(path.dirname(file), { recursive: true });
  await withDocumentLock(file, async (lock) => {
    const like = (await lstatOrNull(file)) ?? (await stat(path.dirname(file)));
    await publishDocument(file, like, async (staged) => {
      await writeFileExactMode(staged, `${JSON.stringify(delivery, null, 2)}\n`, {
        mode: 0o644,
        flag: 'wx',
      });
      await lock.assertHeld();
    });
  });
  return delivery;
}

export interface DeliveredTask extends TaskDelivered {
  readonly task: FoundTask;
}

/** Every closed task of the project against one delivery. */
export async function tasksAgainst(
  cwd: string,
  delivery: TaskDelivery,
): Promise<DeliveredTask[]> {
  const answers: DeliveredTask[] = [];
  for (const task of await projectTasks(cwd, ['done'])) {
    const answer = taskDelivery(
      task.card,
      await readFile(task.absolute, 'utf8'),
      delivery,
    );
    if (answer !== null) answers.push({ task, ...answer });
  }
  return answers;
}
