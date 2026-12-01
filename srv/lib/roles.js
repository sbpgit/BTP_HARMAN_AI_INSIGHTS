'use strict';
/**
 * Security roles (xs-security.json), checked on the server:
 *  - DemandPlanner, SupplyPlanner, DeploymentPlanner, TransportPlanner: read everything, act on (approve, write
 *    back, dismiss) the recommendations and exceptions of their planner type;
 *  - Admin: every planner's actions, plus the auto-approve rules;
 *  - Viewer: read only (lists, explanations, chat; loading runs from IBP into the app).
 * Roles from before (kept so assigned users keep working, without gaining rights): Planner = read and load (like
 * Viewer), PlanningAdmin = Admin.
 */
const PLANNER_ROLE = { demand: 'DemandPlanner', supply: 'SupplyPlanner', deployment: 'DeploymentPlanner', transport: 'TransportPlanner' };
const PLANNER_ROLES = Object.values(PLANNER_ROLE);
const ALL_ROLES = [...PLANNER_ROLES, 'Admin', 'Viewer', 'Planner', 'PlanningAdmin'];

const isAdmin = (user) => !!user && (user.is('Admin') || user.is('PlanningAdmin'));

/** the planner types a user may act for: demand / supply / deployment / transport */
function plannersOf(user) {
  if (!user) return [];
  if (isAdmin(user)) return Object.keys(PLANNER_ROLE);
  return Object.entries(PLANNER_ROLE).filter(([, r]) => user.is(r)).map(([p]) => p);
}
const canAct = (user, planner) => plannersOf(user).includes(planner);

/** the app roles of a user (for the page): planner types, admin, read-only */
function whoami(user) {
  const planners = plannersOf(user), admin = isAdmin(user);
  return { id: user?.id || 'anonymous', planners, admin, readOnly: !planners.length,
    roles: user?._is_privileged ? ['all roles (development)'] : ALL_ROLES.filter((r) => user?.is?.(r)) };
}

module.exports = { PLANNER_ROLE, PLANNER_ROLES, ALL_ROLES, isAdmin, plannersOf, canAct, whoami };
