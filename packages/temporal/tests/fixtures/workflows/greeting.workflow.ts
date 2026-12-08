import { proxyActivities } from '@temporalio/workflow';

interface GreetingActivities {
  greet(name: string): Promise<string>;
}

const { greet } = proxyActivities<GreetingActivities>({
  startToCloseTimeout: '10 seconds',
});

export async function greetingWorkflow(name: string): Promise<string> {
  return greet(name);
}

export const arrowWorkflow = async (): Promise<string> => 'arrow';
