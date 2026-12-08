import type { RbacAssignmentFilter, RbacRole, RbacRoleAssignment, RbacStore } from '../interfaces';
import { sameScope } from '../scope';
import { matchesAssignmentFilter } from './filter';

const cloneRole = (role: RbacRole): RbacRole => ({
  ...role,
  permissions: [...role.permissions],
  createdAt: new Date(role.createdAt),
  updatedAt: new Date(role.updatedAt),
});

const cloneAssignment = (assignment: RbacRoleAssignment): RbacRoleAssignment => ({
  ...assignment,
  scope: assignment.scope ? { ...assignment.scope } : null,
  assignedAt: new Date(assignment.assignedAt),
});

/**
 * Process-local {@link RbacStore}. The default when no store is configured;
 * suitable for tests and single-instance demos, not for production.
 */
export class InMemoryRbacStore implements RbacStore {
  private readonly roles = new Map<string, RbacRole>();
  private readonly assignments = new Map<string, RbacRoleAssignment>();

  async listRoles(): Promise<RbacRole[]> {
    return [...this.roles.values()].map(cloneRole);
  }

  async findRoleById(id: string): Promise<RbacRole | null> {
    const role = this.roles.get(id);
    return role ? cloneRole(role) : null;
  }

  async findRoleByName(name: string): Promise<RbacRole | null> {
    for (const role of this.roles.values()) {
      if (role.name === name) {
        return cloneRole(role);
      }
    }
    return null;
  }

  async findRolesByIds(ids: string[]): Promise<RbacRole[]> {
    const wanted = new Set(ids);
    return [...this.roles.values()].filter((role) => wanted.has(role.id)).map(cloneRole);
  }

  async saveRole(role: RbacRole): Promise<RbacRole> {
    for (const existing of this.roles.values()) {
      if (existing.id !== role.id && existing.name === role.name) {
        throw new Error(`A role named "${role.name}" already exists.`);
      }
    }
    this.roles.set(role.id, cloneRole(role));
    return cloneRole(role);
  }

  async deleteRole(id: string): Promise<boolean> {
    return this.roles.delete(id);
  }

  async findAssignments(filter: RbacAssignmentFilter): Promise<RbacRoleAssignment[]> {
    return [...this.assignments.values()]
      .filter((assignment) => matchesAssignmentFilter(assignment, filter))
      .map(cloneAssignment);
  }

  async saveAssignment(assignment: RbacRoleAssignment): Promise<RbacRoleAssignment> {
    for (const existing of this.assignments.values()) {
      if (
        existing.principalId === assignment.principalId &&
        existing.roleId === assignment.roleId &&
        sameScope(existing.scope, assignment.scope)
      ) {
        return cloneAssignment(existing);
      }
    }
    this.assignments.set(assignment.id, cloneAssignment(assignment));
    return cloneAssignment(assignment);
  }

  async deleteAssignments(filter: RbacAssignmentFilter): Promise<number> {
    let removed = 0;
    for (const [id, assignment] of this.assignments) {
      if (matchesAssignmentFilter(assignment, { ...filter, includeGlobal: false })) {
        this.assignments.delete(id);
        removed += 1;
      }
    }
    return removed;
  }
}
