import { describe, expect, it } from 'bun:test';
import { defaultPermissionMatcher, defineRbacCatalog, splitPermission, type PermissionMatcher } from '../src';
import { catalog, createService } from './helpers';

const projectA = { type: 'project', id: 'a' };
const projectB = { type: 'project', id: 'b' };

describe('catalog', () => {
  it('lists, groups and validates grants', () => {
    expect(catalog.keys()).toContain('project:read');
    expect(catalog.groups().get('Projects')?.map((entry) => entry.key)).toEqual([
      'project:read',
      'project:manage-members',
    ]);
    expect(catalog.isGrantable('project:*')).toBe(true);
    expect(catalog.isGrantable('*')).toBe(true);
    expect(catalog.isGrantable('billing:*')).toBe(false);
    expect(catalog.isGrantable('project:delete')).toBe(false);
  });

  it('rejects duplicates, wildcards and system roles with unknown grants', () => {
    expect(() => defineRbacCatalog({ permissions: ['a:b', 'a:b'] })).toThrow(/duplicate/);
    expect(() => defineRbacCatalog({ permissions: ['a:*'] })).toThrow(/wildcard/);
    expect(() =>
      defineRbacCatalog({ permissions: ['a:b'], roles: [{ id: 'r', name: 'R', permissions: ['c:d'] }] }),
    ).toThrow(/unknown/);
  });
});

describe('RbacService roles', () => {
  it('seeds system roles and refuses to edit or delete them', async () => {
    const { service } = await createService();
    const admin = await service.findRole('admin');
    expect(admin).toMatchObject({ name: 'Administrator', system: true, permissions: ['*'] });
    await expect(service.updateRole('admin', { permissions: [] })).rejects.toThrow(/system role/);
    await expect(service.deleteRole('admin')).rejects.toThrow(/system role/);
  });

  it('creates, updates and deletes custom roles', async () => {
    const { service } = await createService();
    const role = await service.createRole({ name: 'Maintainer', permissions: ['project:*'] }, { actorId: 'u0' });
    expect(role).toMatchObject({ name: 'Maintainer', system: false, createdBy: 'u0' });

    await expect(service.createRole({ name: 'Maintainer', permissions: [] })).rejects.toThrow(/already exists/);
    await expect(service.createRole({ name: 'Bad', permissions: ['billing:pay'] })).rejects.toThrow(/Unknown/);

    const updated = await service.updateRole(role.id, { name: 'Lead', permissions: ['project:read'] });
    expect(updated).toMatchObject({ name: 'Lead', permissions: ['project:read'] });

    await service.assignRole('u1', role.id);
    expect(await service.deleteRole(role.id)).toBe(true);
    expect(await service.listAssignments({ roleId: role.id })).toEqual([]);
  });

  it('accepts unknown permissions when strictCatalog is off', async () => {
    const { service } = await createService({ strictCatalog: false });
    const role = await service.createRole({ name: 'Loose', permissions: ['billing:pay'] });
    expect(role.permissions).toEqual(['billing:pay']);
  });
});

describe('RbacService global vs scoped assignments', () => {
  it('global assignments satisfy every scope; scoped ones only their own', async () => {
    const { service } = await createService();
    const members = await service.createRole({ name: 'Members', permissions: ['project:manage-members'] });

    await service.assignRole('global-user', members.id);
    await service.assignRole('scoped-user', members.id, projectA);

    expect(await service.can('global-user', 'project:manage-members')).toBe(true);
    expect(await service.can('global-user', 'project:manage-members', projectB)).toBe(true);

    expect(await service.can('scoped-user', 'project:manage-members', projectA)).toBe(true);
    expect(await service.can('scoped-user', 'project:manage-members', projectB)).toBe(false);
    // Omitting the scope never promotes a scoped grant to a global one.
    expect(await service.can('scoped-user', 'project:manage-members')).toBe(false);
    expect(await service.can('scoped-user', 'project:manage-members', { type: 'team', id: 'a' })).toBe(false);
  });

  it('unions global and scoped grants and checks ALL-of', async () => {
    const { service } = await createService();
    const members = await service.createRole({ name: 'Members', permissions: ['project:manage-members'] });
    await service.assignRole('u1', 'viewer');
    await service.assignRole('u1', members.id, projectA);

    expect((await service.permissionsFor('u1', projectA)).sort()).toEqual(['project:manage-members', 'project:read']);
    expect(await service.canAll('u1', ['project:read', 'project:manage-members'], projectA)).toBe(true);
    expect(await service.canAll('u1', ['project:read', 'project:manage-members'], projectB)).toBe(false);
  });

  it('assignments are idempotent and unassign targets one scope', async () => {
    const { service } = await createService();
    const first = await service.assignRole('u1', 'viewer', projectA);
    const again = await service.assignRole('u1', 'viewer', projectA);
    expect(again.id).toBe(first.id);
    await service.assignRole('u1', 'viewer');

    expect(await service.unassignRole('u1', 'viewer', projectA)).toBe(true);
    const remaining = await service.listAssignments({ principalId: 'u1' });
    expect(remaining.map((assignment) => assignment.scope)).toEqual([null]);
    expect(await service.revokeAll('u1')).toBe(1);
  });

  it('validates inputs', async () => {
    const { service } = await createService();
    await expect(service.assignRole('u1', 'missing')).rejects.toThrow(/not found/);
    await expect(service.assignRole('', 'viewer')).rejects.toThrow(/blank/);
    await expect(service.assignRole('u1', 'viewer', { type: 'project', id: ' ' })).rejects.toThrow(/non-blank/);
    expect(await service.can('', 'project:read')).toBe(false);
  });

  it('expands wildcards for exact-match consumers', async () => {
    const { service } = await createService();
    const role = await service.createRole({ name: 'Projects', permissions: ['project:*'] });
    await service.assignRole('u1', role.id);
    expect((await service.expandedPermissionsFor('u1')).sort()).toEqual(['project:manage-members', 'project:read']);
  });

  it('rolesFor returns global plus matching scoped roles', async () => {
    const { service } = await createService();
    await service.assignRole('u1', 'viewer');
    await service.assignRole('u1', 'admin', projectA);
    expect((await service.rolesFor('u1')).map((role) => role.id)).toEqual(['viewer']);
    expect((await service.rolesFor('u1', projectA)).map((role) => role.id).sort()).toEqual(['admin', 'viewer']);
  });
});

describe('super-admins', () => {
  it('pass every check by email (case-insensitive) or user id', async () => {
    const { service } = await createService({ superAdmins: { emails: ['Ops@Example.com'], userIds: ['root'] } });
    expect(await service.can({ id: 'u9', email: 'ops@example.COM', emailVerified: true }, 'role:create')).toBe(true);
    expect(await service.can({ id: 'u9', email: 'ops@example.COM', emailVerified: true }, 'project:read', projectA)).toBe(true);
    expect(await service.can('root', 'role:assign')).toBe(true);
    expect(await service.can('u9', 'role:create')).toBe(false);
    expect(await service.can({ id: 'u9', email: 'someone@example.com', emailVerified: true }, 'role:create')).toBe(false);
    expect(await service.permissionsFor({ id: 'u9', email: 'ops@example.com', emailVerified: true })).toContain('*');
  });

  it('ignores unverified or padded emails unless verification is turned off', async () => {
    const { service } = await createService({ superAdmins: ['ops@example.com'] });
    expect(await service.can({ id: 'a', email: 'ops@example.com', emailVerified: false }, 'role:create')).toBe(false);
    expect(await service.can({ id: 'a', email: 'ops@example.com' }, 'role:create')).toBe(false);
    expect(await service.can({ id: 'a', email: 'ops@example.com ', emailVerified: true }, 'role:create')).toBe(false);

    const relaxed = await createService({
      superAdmins: { emails: ['ops@example.com'], requireVerifiedEmail: false },
    });
    expect(await relaxed.service.can({ id: 'a', email: 'ops@example.com' }, 'role:create')).toBe(true);
  });

  it('accepts a plain email list', async () => {
    const { service } = await createService({ superAdmins: ['boss@example.com'] });
    expect(await service.can({ id: 'x', email: 'boss@example.com', emailVerified: true }, 'project:read')).toBe(true);
  });
});

describe('identity-only permissions', () => {
  it('are granted by identity only, never by roles, wildcards or super-admin', async () => {
    const workers = new Set(['worker-1']);
    const { service } = await createService({
      superAdmins: ['ops@example.com'],
      identityOnlyPermissions: ['worker:callback'],
      identityPermissions: ({ id }) => (workers.has(id) ? ['worker:callback'] : []),
    });
    await service.assignRole('u1', 'admin');

    expect(await service.can('worker-1', 'worker:callback')).toBe(true);
    expect(await service.can('u1', 'worker:callback')).toBe(false);
    expect(await service.can({ id: 'u2', email: 'ops@example.com', emailVerified: true }, 'worker:callback')).toBe(false);
    await expect(service.createRole({ name: 'Sneaky', permissions: ['worker:callback'] })).rejects.toThrow();
  });
});

describe('cache', () => {
  it('serves cached grants until a write through the service invalidates them', async () => {
    const { service, store } = await createService({ cacheTtlMs: 60_000 });
    const role = await service.createRole({ name: 'Readers', permissions: ['project:read'] });
    await service.assignRole('u1', role.id);
    expect(await service.can('u1', 'project:read')).toBe(true);

    // A write that bypasses the service is not seen while the entry is fresh.
    await store.deleteAssignments({ principalId: 'u1' });
    expect(await service.can('u1', 'project:read')).toBe(true);

    service.invalidateCache('u1');
    expect(await service.can('u1', 'project:read')).toBe(false);

    await service.assignRole('u1', role.id);
    expect(await service.can('u1', 'project:manage-members')).toBe(false);
    await service.updateRole(role.id, { permissions: ['project:read', 'project:manage-members'] });
    expect(await service.can('u1', 'project:manage-members')).toBe(true);

    await service.unassignRole('u1', role.id);
    expect(await service.can('u1', 'project:read')).toBe(false);
  });

  it('expires entries after the TTL', async () => {
    const { service, store } = await createService({ cacheTtlMs: 20 });
    await service.assignRole('u1', 'viewer');
    expect(await service.can('u1', 'project:read')).toBe(true);
    await store.deleteAssignments({ principalId: 'u1' });
    await Bun.sleep(30);
    expect(await service.can('u1', 'project:read')).toBe(false);
  });

  it('can be disabled', async () => {
    const { service, store } = await createService({ cacheTtlMs: 0 });
    await service.assignRole('u1', 'viewer');
    expect(await service.can('u1', 'project:read')).toBe(true);
    await store.deleteAssignments({ principalId: 'u1' });
    expect(await service.can('u1', 'project:read')).toBe(false);
  });
});

describe('matcher', () => {
  it('supports a custom matcher, e.g. manage implies read', async () => {
    const matcher: PermissionMatcher = (granted, required) => {
      if (defaultPermissionMatcher(granted, required)) return true;
      const { resource, action } = splitPermission(required);
      return action === 'read' && granted.has(`${resource}:manage-members`);
    };
    const { service } = await createService({ matcher });
    const role = await service.createRole({ name: 'M', permissions: ['project:manage-members'] });
    await service.assignRole('u1', role.id);
    expect(await service.can('u1', 'project:read')).toBe(true);
    expect(await service.can('u1', 'role:create')).toBe(false);
  });
});
