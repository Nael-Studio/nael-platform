import { describe, expect, it } from 'bun:test';
import {
  assertWorkflowsRegistered,
  createFakeTemporalClient,
  findUnregisteredWorkflows,
  findUnregisteredWorkflowsByQueue,
  listExportedWorkflows,
} from '../src/testing';

const fixtures = new URL('./fixtures/workflows/index.ts', import.meta.url);
const fixturesDir = new URL('./fixtures/workflows', import.meta.url);

describe('workflow contract helpers', () => {
  it('statically lists exports, following export * re-exports', () => {
    const names = listExportedWorkflows(fixtures);
    expect(Array.from(names).sort()).toEqual(['addWorkflow', 'arrowWorkflow', 'greetingWorkflow']);
    // a directory resolves to its index
    expect(listExportedWorkflows(fixturesDir)).toEqual(names);
  });

  it('lists function exports of an imported module object', () => {
    const names = listExportedWorkflows({ a: () => 1, b: async () => 2, SIGNAL: { name: 'x' } });
    expect(Array.from(names)).toEqual(['a', 'b']);
  });

  it('reports workflow types the worker does not export', () => {
    expect(findUnregisteredWorkflows(['greetingWorkflow', 'goneWorkflow', 'goneWorkflow', 'aWorkflow'], fixtures)).toEqual([
      'aWorkflow',
      'goneWorkflow',
    ]);
    expect(() => assertWorkflowsRegistered(['greetingWorkflow', 'addWorkflow'], fixtures)).not.toThrow();
    expect(() => assertWorkflowsRegistered(['missingWorkflow'], fixtures)).toThrow('missingWorkflow');
  });

  it('checks several queues at once', () => {
    expect(
      findUnregisteredWorkflowsByQueue({
        'sync-worker': { expected: ['greetingWorkflow'], source: fixtures },
        'provisioning-worker': { expected: ['nope'], source: fixtures },
      }),
    ).toEqual({ 'provisioning-worker': ['nope'] });
  });

  it('throws for a missing workflows module', () => {
    expect(() => listExportedWorkflows('/definitely/not/here')).toThrow('No workflows module');
  });
});

describe('createFakeTemporalClient', () => {
  it('records starts and reports duplicates as already started', async () => {
    const fake = createFakeTemporalClient();
    expect((await fake.startIdempotent('wf', { workflowId: 'a', taskQueue: 'q', args: [1] })).started).toBe(true);
    expect((await fake.startIdempotent('wf', { workflowId: 'a', taskQueue: 'q' })).started).toBe(false);
    expect(fake.starts).toEqual([{ workflowType: 'wf', options: { workflowId: 'a', taskQueue: 'q', args: [1] } }]);
  });
});
