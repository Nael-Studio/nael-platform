import type { RbacAssignmentFilter, RbacRoleAssignment } from '../interfaces';
import { sameScope } from '../scope';

/** Reference semantics of {@link RbacAssignmentFilter}, shared by in-process stores. */
export const matchesAssignmentFilter = (
  assignment: RbacRoleAssignment,
  filter: RbacAssignmentFilter,
): boolean => {
  if (filter.principalId !== undefined && assignment.principalId !== filter.principalId) {
    return false;
  }
  if (filter.roleId !== undefined && assignment.roleId !== filter.roleId) {
    return false;
  }
  if (filter.scope === undefined) {
    return true;
  }
  if (sameScope(assignment.scope, filter.scope)) {
    return true;
  }
  return Boolean(filter.includeGlobal) && assignment.scope === null;
};
