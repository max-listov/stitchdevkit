import { observeProcessInstance } from 'stitchkit/process';

console.log(await observeProcessInstance(process.pid));
