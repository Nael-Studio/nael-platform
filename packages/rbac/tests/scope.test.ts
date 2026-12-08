import { describe, expect, it } from 'bun:test';
import { PermissionScope, readPath, readPermissionRequirement, RequirePermission, resolveScopeFromArgs, resolveScopeFromHttp } from '../src';
import type { PermissionScopeBinding } from '../src';

const binding = (path: string, source: PermissionScopeBinding['source'] = 'auto'): PermissionScopeBinding => ({
  path,
  type: 'project',
  source,
});

describe('readPath', () => {
  it('follows dotted paths through own properties only', () => {
    expect(readPath({ input: { projectId: 'p1' } }, 'input.projectId')).toBe('p1');
    expect(readPath({ input: null }, 'input.projectId')).toBeUndefined();
    expect(readPath({}, '__proto__.polluted')).toBeUndefined();
    expect(readPath({}, 'constructor.name')).toBeUndefined();
  });
});

describe('resolveScopeFromArgs (GraphQL)', () => {
  it('reads top-level and nested arguments', () => {
    expect(resolveScopeFromArgs(binding('projectId'), { projectId: 'p1' })).toEqual({ type: 'project', id: 'p1' });
    expect(resolveScopeFromArgs(binding('input.projectId'), { input: { projectId: 'p2' } })).toEqual({
      type: 'project',
      id: 'p2',
    });
    // Padded ids are refused, not trimmed: the handler would see the raw value.
    expect(resolveScopeFromArgs(binding('input.projectId'), { input: { projectId: ' p2 ' } })).toBeNull();
    expect(resolveScopeFromArgs(binding('id'), { id: 42 })).toEqual({ type: 'project', id: '42' });
  });

  it('returns null for missing, blank or non-scalar values', () => {
    expect(resolveScopeFromArgs(binding('projectId'), {})).toBeNull();
    expect(resolveScopeFromArgs(binding('projectId'), { projectId: '   ' })).toBeNull();
    expect(resolveScopeFromArgs(binding('projectId'), { projectId: { $ne: null } })).toBeNull();
    expect(resolveScopeFromArgs(binding('projectId', 'param'), { projectId: 'p1' })).toBeNull();
  });
});

describe('resolveScopeFromHttp', () => {
  it('refuses body-capable sources when the router left the body unread', () => {
    const sources = { params: { projectId: 'p1' }, bodyUnparsed: true };
    expect(resolveScopeFromHttp(binding('projectId', 'auto'), sources)).toBeNull();
    expect(resolveScopeFromHttp(binding('projectId', 'param'), sources)).toEqual({ type: 'project', id: 'p1' });
  });

  it('reads a route param, query value or body path', () => {
    expect(resolveScopeFromHttp(binding('projectId', 'param'), { params: { projectId: 'p1' } })).toEqual({
      type: 'project',
      id: 'p1',
    });
    expect(
      resolveScopeFromHttp(binding('projectId', 'query'), { query: new URLSearchParams('projectId=p2') }),
    ).toEqual({ type: 'project', id: 'p2' });
    expect(
      resolveScopeFromHttp(binding('input.projectId', 'body'), { body: { input: { projectId: 'p3' } } }),
    ).toEqual({ type: 'project', id: 'p3' });
  });

  it('honours an explicit source', () => {
    expect(
      resolveScopeFromHttp(binding('projectId', 'param'), {
        params: {},
        query: new URLSearchParams('projectId=p2'),
      }),
    ).toBeNull();
  });

  it('auto accepts agreeing sources and refuses conflicting ones', () => {
    expect(
      resolveScopeFromHttp(binding('projectId'), {
        params: { projectId: 'p1' },
        body: { projectId: 'p1' },
      }),
    ).toEqual({ type: 'project', id: 'p1' });
    expect(
      resolveScopeFromHttp(binding('projectId'), {
        params: { projectId: 'p1' },
        query: new URLSearchParams('projectId=p2'),
      }),
    ).toBeNull();
  });

  it('refuses repeated query keys and blank values', () => {
    expect(
      resolveScopeFromHttp(binding('projectId', 'query'), {
        query: new URLSearchParams('projectId=p1&projectId=p2'),
      }),
    ).toBeNull();
    expect(resolveScopeFromHttp(binding('projectId'), { body: { projectId: '' } })).toBeNull();
    expect(resolveScopeFromHttp(binding('projectId'), {})).toBeNull();
  });
});

describe('decorators', () => {
  it('method-level metadata replaces class-level', () => {
    @RequirePermission('project:read')
    class Controller {
      list() {}

      @RequirePermission('project:read', 'project:manage-members')
      @PermissionScope('input.projectId', { type: 'project' })
      update() {}
    }

    expect(readPermissionRequirement(Controller, 'list')).toEqual({
      permissions: ['project:read'],
      scope: undefined,
    });
    expect(readPermissionRequirement(Controller, 'update')).toEqual({
      permissions: ['project:read', 'project:manage-members'],
      scope: { path: 'input.projectId', type: 'project', source: 'auto' },
    });
  });

  it('rejects empty declarations', () => {
    expect(() => RequirePermission()).toThrow();
    expect(() => PermissionScope('', 'project')).toThrow();
    expect(() => PermissionScope('projectId', '')).toThrow();
  });
});
