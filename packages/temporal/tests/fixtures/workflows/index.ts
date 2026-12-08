import { proxyActivities } from '@temporalio/workflow';

export * from './greeting.workflow';

const { add } = proxyActivities<{ add(a: number, b: number): Promise<number> }>({
  startToCloseTimeout: '10 seconds',
});

export async function addWorkflow(a: number, b: number): Promise<number> {
  return add(a, b);
}
