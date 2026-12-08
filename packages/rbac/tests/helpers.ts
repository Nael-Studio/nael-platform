import {
  defineRbacCatalog,
  InMemoryRbacStore,
  normalizeRbacOptions,
  RbacService,
  type RbacModuleOptions,
  type RbacStore,
} from '../src';

export const catalog = defineRbacCatalog({
  permissions: [
    { key: 'project:read', description: 'View projects', group: 'Projects' },
    { key: 'project:manage-members', description: 'Manage members', group: 'Projects' },
    { key: 'role:create', description: 'Create roles', group: 'Admin' },
    { key: 'role:assign', description: 'Assign roles', group: 'Admin' },
    { key: 'worker:callback', description: 'Worker callbacks (service accounts only)' },
  ],
  roles: [
    { id: 'admin', name: 'Administrator', permissions: ['*'] },
    { id: 'viewer', name: 'Viewer', permissions: ['project:read'] },
  ],
});

export const createService = async (
  overrides: Partial<RbacModuleOptions> = {},
  store: RbacStore = new InMemoryRbacStore(),
): Promise<{ service: RbacService; store: RbacStore }> => {
  const service = new RbacService(normalizeRbacOptions({ catalog, ...overrides }), store);
  await service.onModuleInit();
  return { service, store };
};
