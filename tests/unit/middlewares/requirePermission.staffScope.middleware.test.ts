import { NextFunction, Response } from 'express';
import { AppRequest } from '@interfaces/utils.interface';
import { ROLES } from '@shared/constants/roles.constants';
import { PermissionResource, PermissionAction } from '@interfaces/utils.interface';

const mockLogger = {
  error: jest.fn(),
  info: jest.fn(),
  debug: jest.fn(),
  warn: jest.fn(),
  trace: jest.fn(),
};
jest.mock('@utils/helpers', () => ({
  createLogger: jest.fn(() => mockLogger),
  generateShortUID: jest.fn(() => 'test-uid'),
  JWT_KEY_NAMES: {},
  extractMulterFiles: jest.fn(() => []),
}));
jest.mock('@utils/index', () => ({
  createLogger: jest.fn(() => mockLogger),
  generateShortUID: jest.fn(() => 'test-uid'),
  JWT_KEY_NAMES: {},
  extractMulterFiles: jest.fn(() => []),
  httpStatusCodes: {
    OK: 200,
    BAD_REQUEST: 400,
    UNAUTHORIZED: 401,
    FORBIDDEN: 403,
    NOT_FOUND: 404,
    SERVICE_UNAVAILABLE: 503,
    INTERNAL_SERVER_ERROR: 500,
  },
}));
jest.mock('@di/index', () => ({ container: { createScope: jest.fn() } }));
jest.mock('@shared/languages', () => ({
  t: (key: string) => key,
  LanguageService: jest.fn(),
}));
jest.mock('@shared/languages/language.service', () => ({
  LanguageService: jest.fn(),
}));

import { PermissionService } from '@services/permission/permission.service';
import {
  requireTenantDirectoryPermission,
  requirePermissionWithContext,
  requirePropertyPermission,
  requireLeasePermission,
  requirePermission,
} from '@shared/middlewares';

const CUID = 'client-abc-123';
const STAFF_ID = 'staff-sub-1';

const permissionService = new PermissionService();

function makeReq(department?: string): Partial<AppRequest> {
  return {
    method: 'GET',
    params: { cuid: CUID },
    container: { cradle: { permissionService } } as any,
    context: {
      currentuser: {
        sub: STAFF_ID,
        uid: `uid-${STAFF_ID}`,
        client: { cuid: CUID, role: ROLES.STAFF },
        clients: [{ cuid: CUID, isConnected: true }],
        employeeInfo: department ? { department } : undefined,
      },
    } as any,
  };
}

const run = async (
  middleware: ReturnType<typeof requirePermission>,
  req: Partial<AppRequest>
): Promise<jest.Mock> => {
  const next = jest.fn();
  await middleware(req as any, {} as Response, next as unknown as NextFunction);
  return next;
};

const allowed = (next: jest.Mock) => expect(next).toHaveBeenCalledWith();
const denied = (next: jest.Mock) =>
  expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 403 }));

describe('staff scope fallback — requirePermission', () => {
  beforeEach(() => jest.clearAllMocks());

  it('lets maintenance staff reach list routes they hold only list:assigned for', async () => {
    allowed(
      await run(
        requirePermission(PermissionResource.MAINTENANCE, PermissionAction.LIST),
        makeReq('maintenance')
      )
    );
    allowed(
      await run(
        requirePermission(PermissionResource.PROPERTY, PermissionAction.LIST),
        makeReq('maintenance')
      )
    );
  });

  it('returns 403 to maintenance staff on any-only routes', async () => {
    denied(
      await run(
        requirePermission(PermissionResource.MAINTENANCE, PermissionAction.CREATE),
        makeReq('maintenance')
      )
    );
    denied(
      await run(
        requirePermission(PermissionResource.MAINTENANCE, PermissionAction.STATS),
        makeReq('maintenance')
      )
    );
    denied(
      await run(
        requirePermission(PermissionResource.PAYMENT, PermissionAction.LIST),
        makeReq('maintenance')
      )
    );
  });

  it('returns 403 to security staff on lease, payment and expense routes', async () => {
    for (const resource of [
      PermissionResource.LEASE,
      PermissionResource.PAYMENT,
      PermissionResource.EXPENSE,
    ]) {
      denied(await run(requirePermission(resource, PermissionAction.READ), makeReq('security')));
      denied(await run(requirePermission(resource, PermissionAction.LIST), makeReq('security')));
    }
  });
});

describe('staff scope fallback — requirePermissionWithContext', () => {
  beforeEach(() => jest.clearAllMocks());

  it('falls back to :assigned for reads when the context has no owner', async () => {
    const middleware = requirePermissionWithContext(
      PermissionResource.MAINTENANCE,
      PermissionAction.READ,
      () => ({})
    );
    allowed(await run(middleware, makeReq('maintenance')));
  });

  it('falls back to :assigned for writes only when the record assignees are known', async () => {
    const assignedToMe = requirePermissionWithContext(
      PermissionResource.PROPERTY,
      PermissionAction.UPDATE,
      () => ({ resourceId: 'pid-1', assignedUsers: [STAFF_ID] })
    );
    const assignedToSomeoneElse = requirePermissionWithContext(
      PermissionResource.PROPERTY,
      PermissionAction.UPDATE,
      () => ({ resourceId: 'pid-1', assignedUsers: ['other-staff'] })
    );
    const noAssignees = requirePermissionWithContext(
      PermissionResource.PROPERTY,
      PermissionAction.UPDATE,
      () => ({ resourceId: 'pid-1', assignedUsers: [] })
    );

    allowed(await run(assignedToMe, makeReq('operations')));
    denied(await run(assignedToSomeoneElse, makeReq('operations')));
    denied(await run(noAssignees, makeReq('operations')));
  });

  it('keeps the :any check for staff without a department', async () => {
    // Staff without a department keep only the minimal base grants (properties)
    const propertyRead = requirePermissionWithContext(
      PermissionResource.PROPERTY,
      PermissionAction.READ,
      () => ({})
    );
    allowed(await run(propertyRead, makeReq()));

    const leaseRead = requirePermissionWithContext(
      PermissionResource.LEASE,
      PermissionAction.READ,
      () => ({})
    );
    denied(await run(leaseRead, makeReq()));
    denied(await run(leaseRead, makeReq('security')));
  });
});

describe('requirePropertyPermission — staff property edits', () => {
  beforeEach(() => jest.clearAllMocks());

  // Every property has a manager; the middleware reads managedBy/assignedStaff from it
  const OTHER_MANAGER = 'manager-sub-9';

  function makePropertyReq(
    department: string,
    property: { managedBy: string; assignedStaff: string[] } | null
  ): Partial<AppRequest> {
    const req = makeReq(department);
    req.params = { cuid: CUID, pid: 'pid-1' };
    (req.container as any).cradle.propertyDAO = {
      findFirst: jest.fn().mockResolvedValue(property),
    };
    return req;
  }

  const update = () => requirePropertyPermission(PermissionAction.UPDATE);

  it('lets management staff edit any property', async () => {
    // Managed by someone else on purpose: only the :any grant can allow this
    allowed(
      await run(
        update(),
        makePropertyReq('management', { managedBy: OTHER_MANAGER, assignedStaff: [] })
      )
    );
  });

  it('lets operations staff edit the properties they are assigned to or manage', async () => {
    allowed(
      await run(
        update(),
        makePropertyReq('operations', { managedBy: OTHER_MANAGER, assignedStaff: [STAFF_ID] })
      )
    );
    allowed(
      await run(update(), makePropertyReq('operations', { managedBy: STAFF_ID, assignedStaff: [] }))
    );
    denied(
      await run(
        update(),
        makePropertyReq('operations', {
          managedBy: OTHER_MANAGER,
          assignedStaff: ['other-staff'],
        })
      )
    );
  });

  it('denies staff without :any when the property does not exist', async () => {
    // No property means no assignees to match, so this is a 403 rather than a 404
    denied(await run(update(), makePropertyReq('operations', null)));
  });

  it('lets management staff through to the handler when the property does not exist', async () => {
    // :any skips the lookup; the handler then answers 404
    allowed(await run(update(), makePropertyReq('management', null)));
  });

  it('keeps maintenance, accounting and security staff read-only', async () => {
    for (const department of ['maintenance', 'accounting', 'security']) {
      denied(
        await run(
          update(),
          makePropertyReq(department, { managedBy: STAFF_ID, assignedStaff: [STAFF_ID] })
        )
      );
    }
  });
});

describe('requireLeasePermission — lease edits and deletes', () => {
  beforeEach(() => jest.clearAllMocks());

  const OTHER_USER = 'someone-else-sub';
  const PROPERTY_ID = 'property-object-id';

  function makeLeaseReq(
    department: string,
    {
      lease = { property: { id: PROPERTY_ID }, createdBy: OTHER_USER },
      property = { managedBy: OTHER_USER, assignedStaff: [] as string[] },
    }: {
      lease?: { property: { id: string }; createdBy: string } | null;
      property?: { managedBy: string; assignedStaff: string[] } | null;
    } = {}
  ): Partial<AppRequest> {
    const req = makeReq(department);
    req.params = { cuid: CUID, luid: 'luid-1' };
    (req.container as any).cradle.leaseDAO = { findFirst: jest.fn().mockResolvedValue(lease) };
    (req.container as any).cradle.propertyDAO = {
      findFirst: jest.fn().mockResolvedValue(property),
    };
    return req;
  }

  const update = () => requireLeasePermission(PermissionAction.UPDATE);
  const remove = () => requireLeasePermission(PermissionAction.DELETE);

  it('lets management staff edit and delete leases on properties they manage or are assigned to', async () => {
    for (const middleware of [update(), remove()]) {
      allowed(
        await run(
          middleware,
          makeLeaseReq('management', {
            property: { managedBy: STAFF_ID, assignedStaff: [] },
          })
        )
      );
      allowed(
        await run(
          middleware,
          makeLeaseReq('management', {
            property: { managedBy: OTHER_USER, assignedStaff: [STAFF_ID] },
          })
        )
      );
    }
  });

  it('lets management staff act on a lease they created', async () => {
    allowed(
      await run(
        remove(),
        makeLeaseReq('management', {
          lease: { property: { id: PROPERTY_ID }, createdBy: STAFF_ID },
        })
      )
    );
  });

  it("stops management staff from editing or deleting another staff member's lease", async () => {
    denied(await run(update(), makeLeaseReq('management')));
    denied(await run(remove(), makeLeaseReq('management')));
  });

  it('denies staff when the lease does not exist', async () => {
    denied(await run(remove(), makeLeaseReq('management', { lease: null })));
  });

  it('keeps security, maintenance and accounting staff out even on their own properties', async () => {
    for (const department of ['security', 'maintenance', 'accounting']) {
      const req = makeLeaseReq(department, {
        lease: { property: { id: PROPERTY_ID }, createdBy: STAFF_ID },
        property: { managedBy: STAFF_ID, assignedStaff: [STAFF_ID] },
      });
      denied(await run(update(), req));
      denied(await run(remove(), req));
    }
  });

  it('lets managers delete any lease without looking it up', async () => {
    const req = makeLeaseReq('management');
    (req.context as any).currentuser.client.role = ROLES.MANAGER;
    (req.context as any).currentuser.employeeInfo = undefined;

    allowed(await run(remove(), req));
    expect((req.container as any).cradle.leaseDAO.findFirst).not.toHaveBeenCalled();
  });
});

describe('requireTenantDirectoryPermission — tenant lookups', () => {
  beforeEach(() => jest.clearAllMocks());

  it.each(['maintenance', 'security'])(
    'lets %s staff in, limited to tenants on their assigned properties',
    async (department) => {
      for (const action of [PermissionAction.LIST, PermissionAction.READ] as const) {
        const req = makeReq(department);
        allowed(await run(requireTenantDirectoryPermission(action) as any, req));
        expect((req as any).context.tenantDirectoryScope).toBe('assigned');
      }
    }
  );

  it('keeps the full tenant directory for departments with user access (no scope set)', async () => {
    for (const department of ['accounting', 'operations', 'management']) {
      const req = makeReq(department);
      allowed(await run(requireTenantDirectoryPermission(PermissionAction.LIST) as any, req));
      expect((req as any).context.tenantDirectoryScope).toBeUndefined();
    }
  });

  it('blocks staff without a department (minimal grants only)', async () => {
    denied(await run(requireTenantDirectoryPermission(PermissionAction.LIST) as any, makeReq()));
  });

  it("blocks another client's tenant directory", async () => {
    const req = makeReq('maintenance');
    (req as any).params = { cuid: 'other-client-999' };
    denied(await run(requireTenantDirectoryPermission(PermissionAction.LIST) as any, req));
  });
});
