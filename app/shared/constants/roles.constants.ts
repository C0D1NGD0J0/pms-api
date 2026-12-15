/**
 * Centralized role constants for the PMS application
 *
 * This file serves as the single source of truth for all role definitions
 * throughout the application. All hardcoded role strings should be replaced
 * with references to these constants.
 */

/**
 * User role enumeration
 * Defines all available user roles in the system
 */
export enum IUserRole {
  SUPER_ADMIN = 'super-admin',
  ROOT_ADMIN = 'root-admin',
  MANAGER = 'manager',
  TENANT = 'tenant',
  VENDOR = 'vendor',
  OWNER = 'owner',
  ADMIN = 'admin',
  STAFF = 'staff',
}

/**
 * Role constants object for easier access and usage
 * Provides the same values as IUserRole enum but in object format
 */
export const ROLES = {
  ROOT_ADMIN: 'root-admin',
  SUPER_ADMIN: 'super-admin',
  ADMIN: 'admin',
  MANAGER: 'manager',
  STAFF: 'staff',
  TENANT: 'tenant',
  OWNER: 'owner',
  VENDOR: 'vendor',
} as const;

/**
 * Type definition for user roles (maintained for backward compatibility)
 */
export type IUserRoleType =
  | 'root-admin'
  | 'super-admin'
  | 'admin'
  | 'tenant'
  | 'owner'
  | 'manager'
  | 'staff'
  | 'landlord'
  | 'vendor';

/**
 * Type definition for role values
 * Ensures type safety when using role constants
 */
export type RoleType = (typeof ROLES)[keyof typeof ROLES];

/**
 * Common role groupings for business logic
 */
export const ROLE_GROUPS = {
  EMPLOYEE_ROLES: [ROLES.SUPER_ADMIN, ROLES.ADMIN, ROLES.MANAGER, ROLES.STAFF],
  MANAGEMENT_ROLES: [ROLES.SUPER_ADMIN, ROLES.ADMIN, ROLES.MANAGER],
  PROPERTY_APPROVAL_ROLES: [ROLES.SUPER_ADMIN, ROLES.ADMIN, ROLES.MANAGER],
  PROPERTY_VERIFICATION_ROLES: [ROLES.SUPER_ADMIN, ROLES.ADMIN, ROLES.MANAGER],
  PROPERTY_STAFF_ROLES: [ROLES.STAFF],
  BILLING_ROLES: [ROLES.ROOT_ADMIN, ROLES.SUPER_ADMIN],
  EXTERNAL_ROLES: [ROLES.TENANT, ROLES.OWNER, ROLES.VENDOR],
} as const;

/**
 * Helper functions for role operations
 */
export const RoleHelpers = {
  /**
   * Check if a role is an employee role
   */
  isEmployeeRole: (role: string): boolean => {
    return ROLE_GROUPS.EMPLOYEE_ROLES.includes(role as any);
  },

  /**
   * Check if a role is a management role
   */
  isManagementRole: (role: string): boolean => {
    return ROLE_GROUPS.MANAGEMENT_ROLES.includes(role as any);
  },

  /**
   * Check if a role can approve properties
   */
  canApproveProperty: (role: string): boolean => {
    return ROLE_GROUPS.PROPERTY_APPROVAL_ROLES.includes(role as any);
  },

  /**
   * Check if a role can verify property ownership
   */
  canVerifyProperty: (role: string): boolean => {
    return ROLE_GROUPS.PROPERTY_VERIFICATION_ROLES.includes(role as any);
  },

  /**
   * Check if a role is an external role (tenant/owner/vendor)
   */
  isExternalRole: (role: string): boolean => {
    return ROLE_GROUPS.EXTERNAL_ROLES.includes(role as any);
  },

  /**
   * Get all role values as array
   */
  getAllRoles: (): string[] => {
    return Object.values(ROLES);
  },

  /**
   * Validate if a string is a valid role
   */
  isValidRole: (role: string): role is RoleType => {
    return Object.values(ROLES).includes(role as RoleType);
  },
};

/**
 * Role priority order — index 0 = highest privilege.
 * Used to determine the effective (primary) role when a user holds multiple roles.
 */
export const ROLE_PRIORITY: IUserRoleType[] = [
  'root-admin',
  'super-admin',
  'admin',
  'manager',
  'staff',
  'tenant',
  'owner',
  'vendor',
];

/**
 * Returns the highest-privilege role from the given array.
 * Used to compute `primaryRole` whenever a user's roles change.
 */
export function resolveHighestRole(roles: IUserRoleType[]): IUserRoleType {
  return roles.reduce((best, current) =>
    ROLE_PRIORITY.indexOf(current) < ROLE_PRIORITY.indexOf(best) ? current : best
  );
}

/**
 * Role validation arrays for validation schemas
 */
export const ROLE_VALIDATION = {
  ALL_ROLES: Object.values(ROLES) as [string, ...string[]],
  EMPLOYEE_ROLES: [...ROLE_GROUPS.EMPLOYEE_ROLES] as [string, ...string[]],
  MANAGEMENT_ROLES: [...ROLE_GROUPS.MANAGEMENT_ROLES] as [string, ...string[]],
  EXTERNAL_ROLES: [...ROLE_GROUPS.EXTERNAL_ROLES] as [string, ...string[]],
  // Roles that can be granted by invitation. Account-owner roles (super-admin,
  // root-admin) are never invitable.
  INVITABLE_ROLES: [
    ROLES.ADMIN,
    ROLES.MANAGER,
    ROLES.STAFF,
    ROLES.TENANT,
    ROLES.OWNER,
    ROLES.VENDOR,
  ] as [string, ...string[]],
} as const;

export default ROLES;
