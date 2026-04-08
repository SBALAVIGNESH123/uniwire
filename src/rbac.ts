/**
 * UniWire — RBAC Access Control
 *
 * Role-Based Access Control for per-user, per-backend, per-operation
 * permissions. Checks every query against the access control policy
 * and rejects unauthorized operations.
 *
 * Config example:
 *   access_control:
 *     roles:
 *       readonly:
 *         allow: [SELECT]
 *         deny: [INSERT, UPDATE, DELETE, DROP, CREATE]
 *       admin:
 *         allow: [ALL]
 *     users:
 *       analyst: { role: readonly, backends: [analytics_db] }
 *       app_user: { role: admin, backends: [main_db, cache] }
 */

import { logger } from './logger';

export type SqlOperation =
  | 'SELECT'
  | 'INSERT'
  | 'UPDATE'
  | 'DELETE'
  | 'CREATE'
  | 'DROP'
  | 'ALTER'
  | 'SET'
  | 'SHOW'
  | 'ALL';

export interface RoleConfig {
  allow: SqlOperation[];
  deny?: SqlOperation[];
}

export interface UserAccessConfig {
  role: string;
  /** Allowed backends (empty = all backends) */
  backends?: string[];
}

export interface AccessControlConfig {
  /** If true, allow queries when no RBAC rules match (default: true for backwards compat) */
  defaultAllow?: boolean;
  roles: Record<string, RoleConfig>;
  users: Record<string, UserAccessConfig>;
}

export interface AccessCheckResult {
  allowed: boolean;
  reason?: string;
}

export class RBACEngine {
  private roles: Record<string, RoleConfig> = {};
  private users: Record<string, UserAccessConfig> = {};
  private enabled = false;
  private defaultAllow: boolean;
  private auditDenyCount = 0;

  constructor(config?: AccessControlConfig) {
    if (config) {
      this.roles = config.roles;
      this.users = config.users;
      this.enabled = true;
      this.defaultAllow = config.defaultAllow ?? true;

      logger.info('RBAC engine initialized', {
        roles: Object.keys(this.roles).length,
        users: Object.keys(this.users).length,
        defaultAllow: this.defaultAllow,
      });
    } else {
      this.defaultAllow = true;
    }
  }

  /**
   * Check if a user is allowed to perform an operation on a backend.
   *
   * @param user - The connecting username
   * @param operation - The SQL operation type (SELECT, INSERT, etc.)
   * @param backend - The target backend name
   * @returns AccessCheckResult with allowed boolean and denial reason
   */
  check(user: string, operation: string, backend: string): AccessCheckResult {
    // If RBAC is not configured, allow everything
    if (!this.enabled) {
      return { allowed: true };
    }

    // Normalize operation
    const op = operation.toUpperCase() as SqlOperation;

    // Look up user config
    const userConfig = this.users[user];
    if (!userConfig) {
      // User not in RBAC config — use default policy
      if (this.defaultAllow) {
        return { allowed: true };
      }
      this.auditDeny(user, op, backend, 'User not in access control list');
      return {
        allowed: false,
        reason: `Access denied: user "${user}" is not authorized`,
      };
    }

    // Check backend access
    if (userConfig.backends && userConfig.backends.length > 0) {
      if (!userConfig.backends.includes(backend)) {
        this.auditDeny(user, op, backend, 'Backend not in allowed list');
        return {
          allowed: false,
          reason: `Access denied: user "${user}" cannot access backend "${backend}"`,
        };
      }
    }

    // Look up role
    const role = this.roles[userConfig.role];
    if (!role) {
      logger.warn('RBAC: role not found', { user, role: userConfig.role });
      return this.defaultAllow
        ? { allowed: true }
        : { allowed: false, reason: `Access denied: role "${userConfig.role}" not defined` };
    }

    // Check deny list first (deny takes precedence)
    if (role.deny && role.deny.length > 0) {
      if (role.deny.includes(op) || role.deny.includes('ALL')) {
        this.auditDeny(user, op, backend, `Denied by role "${userConfig.role}"`);
        return {
          allowed: false,
          reason: `Access denied: ${op} is not allowed for role "${userConfig.role}"`,
        };
      }
    }

    // Check allow list
    if (role.allow.includes('ALL') || role.allow.includes(op)) {
      return { allowed: true };
    }

    // Operation not in allow list
    this.auditDeny(user, op, backend, `Not in allow list for role "${userConfig.role}"`);
    return {
      allowed: false,
      reason: `Access denied: ${op} is not allowed for role "${userConfig.role}"`,
    };
  }

  /** Log a denied access attempt for audit trail */
  private auditDeny(user: string, operation: string, backend: string, reason: string): void {
    this.auditDenyCount++;
    logger.warn('RBAC ACCESS DENIED', {
      user,
      operation,
      backend,
      reason,
      denyCount: this.auditDenyCount,
    });
  }

  /** Check if RBAC is configured and active */
  isEnabled(): boolean {
    return this.enabled;
  }

  /** Get audit stats */
  getStats(): { enabled: boolean; roles: number; users: number; denials: number } {
    return {
      enabled: this.enabled,
      roles: Object.keys(this.roles).length,
      users: Object.keys(this.users).length,
      denials: this.auditDenyCount,
    };
  }
}
