import { ROLES } from '@shared/constants/roles.constants';
import { SearchService } from '@services/search/search.service';
import { PermissionService } from '@services/permission/permission.service';
import { PermissionResource, IRequestContext } from '@interfaces/utils.interface';

const cuid = 'CLIENT_SEARCH_CUID';

const makeContext = (
  role: string,
  department?: string,
  entitlements: Record<string, boolean> | null = { vendorManagement: true }
): IRequestContext =>
  ({
    currentuser: {
      sub: '507f1f77bcf86cd799439011',
      client: { cuid, role },
      employeeInfo: department ? { department } : undefined,
    },
    entitlements: entitlements ? { entitlements } : undefined,
    request: { params: { cuid }, query: {} },
  }) as unknown as IRequestContext;

const tenants = [
  { uid: 'UID1', email: 'jane@example.com', fullName: 'Jane Doe' },
  { uid: 'UID2', email: 'noname@example.com' },
];
const employees = [
  {
    uid: 'UID9',
    email: 'sam@example.com',
    fullName: 'Sam Staff',
    employeeInfo: { jobTitle: 'Leasing agent' },
  },
];

const createMocks = () => ({
  permissionService: {
    checkPermission: jest.fn().mockResolvedValue({ granted: true }),
  },
  propertyService: {
    getClientProperties: jest.fn().mockResolvedValue({
      success: true,
      data: {
        items: [{ pid: 'PID1', name: 'Maple Court', address: { fullAddress: '1 Maple St' } }],
      },
    }),
  },
  userService: {
    getFilteredUsers: jest.fn(async (_cuid: string, { role }: { role: string[] }) => ({
      success: true,
      data: { items: role.includes('tenant') ? tenants : employees },
    })),
  },
  vendorService: {
    getFilteredVendors: jest.fn().mockResolvedValue({
      success: true,
      data: {
        items: [
          {
            uid: 'VUSER1',
            email: 'bo@aceplumbing.com',
            vendorInfo: { vuid: 'VUID1', companyName: 'Ace Plumbing', contactPerson: 'Bo Ace' },
          },
          // A vendor without a vuid can't be opened, so it is left out
          { uid: 'VUSER2', email: 'orphan@example.com', vendorInfo: { vuid: '' } },
        ],
      },
    }),
  },
  leaseService: {
    getFilteredLeases: jest.fn().mockResolvedValue({
      items: [
        { luid: 'LUID1', leaseNumber: 'LS-001', propertyAddress: '1 Maple St', status: 'active' },
      ],
    }),
  },
  maintenanceRequestService: {
    listRequests: jest.fn().mockResolvedValue({
      success: true,
      data: { items: [{ mruid: 'MR-001', title: 'Leaky sink', status: 'open' }] },
    }),
  },
});

const buildService = (mocks: ReturnType<typeof createMocks>) =>
  new SearchService(mocks as unknown as ConstructorParameters<typeof SearchService>[0]);

describe('SearchService.globalSearch', () => {
  let mocks: ReturnType<typeof createMocks>;
  let service: SearchService;

  beforeEach(() => {
    mocks = createMocks();
    service = buildService(mocks);
  });

  it('maps every record type to the flat result shape', async () => {
    const result = await service.globalSearch(cuid, makeContext(ROLES.MANAGER), 'maple');

    expect(result.data.results).toEqual([
      { type: 'property', id: 'PID1', title: 'Maple Court', subtitle: '1 Maple St' },
      { type: 'tenant', id: 'UID1', title: 'Jane Doe', subtitle: 'jane@example.com' },
      { type: 'tenant', id: 'UID2', title: 'noname@example.com', subtitle: 'noname@example.com' },
      { type: 'staff', id: 'UID9', title: 'Sam Staff', subtitle: 'Leasing agent' },
      { type: 'vendor', id: 'VUID1', title: 'Ace Plumbing', subtitle: 'Bo Ace' },
      {
        type: 'lease',
        id: 'LUID1',
        title: 'LS-001',
        subtitle: '1 Maple St',
        status: 'active',
      },
      {
        type: 'serviceRequest',
        id: 'MR-001',
        title: 'Leaky sink',
        subtitle: 'MR-001',
        status: 'open',
      },
    ]);
  });

  it('passes the trimmed term and a limit of 5 to every existing lookup', async () => {
    const context = makeContext(ROLES.MANAGER);
    await service.globalSearch(cuid, context, '  maple  ');

    expect(mocks.propertyService.getClientProperties).toHaveBeenCalledWith(
      cuid,
      context.currentuser,
      { filters: { searchTerm: 'maple' }, pagination: { page: 1, limit: 5 } }
    );
    expect(mocks.userService.getFilteredUsers).toHaveBeenCalledWith(
      cuid,
      { role: ['tenant'], search: 'maple' },
      { limit: 5, skip: 0 }
    );
    expect(mocks.userService.getFilteredUsers).toHaveBeenCalledWith(
      cuid,
      { role: ['super-admin', 'admin', 'manager', 'staff'], search: 'maple' },
      { limit: 5, skip: 0 }
    );
    expect(mocks.vendorService.getFilteredVendors).toHaveBeenCalledWith(
      cuid,
      { search: 'maple' },
      { limit: 5, skip: 0 }
    );
    expect(mocks.leaseService.getFilteredLeases).toHaveBeenCalledWith(
      cuid,
      { search: 'maple' },
      { page: 1, limit: 5 },
      context
    );
    expect(mocks.maintenanceRequestService.listRequests).toHaveBeenCalledWith(
      context,
      { search: 'maple' },
      { page: 1, limit: 5 }
    );
  });

  it('skips record types the caller cannot list', async () => {
    mocks.permissionService.checkPermission.mockImplementation(async ({ resource }) => ({
      granted: resource !== PermissionResource.USER && resource !== PermissionResource.LEASE,
    }));

    const result = await service.globalSearch(cuid, makeContext(ROLES.STAFF), 'maple');

    expect(mocks.userService.getFilteredUsers).not.toHaveBeenCalled();
    expect(mocks.leaseService.getFilteredLeases).not.toHaveBeenCalled();
    // Staff and tenants both need USER list
    expect(result.data.results.map((r) => r.type)).toEqual([
      'property',
      'vendor',
      'serviceRequest',
    ]);
  });

  it('checks LIST permission with the caller role, department and client context', async () => {
    await service.globalSearch(cuid, makeContext(ROLES.STAFF, 'operations'), 'maple');

    expect(mocks.permissionService.checkPermission).toHaveBeenCalledTimes(6);
    expect(mocks.permissionService.checkPermission).toHaveBeenCalledWith(
      expect.objectContaining({
        role: ROLES.STAFF,
        department: 'operations',
        resource: PermissionResource.PROPERTY,
        action: 'list',
        context: expect.objectContaining({ clientId: cuid }),
      })
    );
  });

  it('drops only the failed record type and returns the rest', async () => {
    mocks.leaseService.getFilteredLeases.mockRejectedValue(new Error('lease lookup failed'));

    const result = await service.globalSearch(cuid, makeContext(ROLES.MANAGER), 'maple');

    const types = result.data.results.map((r) => r.type);
    expect(types).not.toContain('lease');
    expect(types).toEqual(['property', 'tenant', 'tenant', 'staff', 'vendor', 'serviceRequest']);
  });

  it.each([
    ['lacks vendor management', { vendorManagement: false }],
    ['entitlements could not be loaded', null],
  ])('leaves vendors out when the plan %s', async (_label, entitlements) => {
    const result = await service.globalSearch(
      cuid,
      makeContext(ROLES.MANAGER, undefined, entitlements),
      'maple'
    );

    expect(mocks.vendorService.getFilteredVendors).not.toHaveBeenCalled();
    expect(result.data.results.map((r) => r.type)).not.toContain('vendor');
  });

  it('falls back to the email when a staff member has no job title', async () => {
    mocks.userService.getFilteredUsers.mockImplementation(
      async (_cuid: string, { role }: { role: string[] }) => ({
        success: true,
        data: {
          items: role.includes('tenant') ? [] : [{ uid: 'UID8', email: 'ana@example.com' }],
        },
      })
    );

    const result = await service.globalSearch(cuid, makeContext(ROLES.MANAGER), 'ana');

    expect(result.data.results).toContainEqual({
      type: 'staff',
      id: 'UID8',
      title: 'ana@example.com',
      subtitle: 'ana@example.com',
    });
  });

  it('returns no results and makes no lookups for a term under 2 characters', async () => {
    const result = await service.globalSearch(cuid, makeContext(ROLES.MANAGER), ' a ');

    expect(result).toEqual(expect.objectContaining({ success: true, data: { results: [] } }));
    expect(mocks.permissionService.checkPermission).not.toHaveBeenCalled();
    expect(mocks.propertyService.getClientProperties).not.toHaveBeenCalled();
  });

  it('with real permissions, base staff search neither tenants nor staff, and tenants search nothing', async () => {
    const realPermissionMocks = { ...mocks, permissionService: new PermissionService() };
    const realService = buildService(realPermissionMocks as any);

    const staffResult = await realService.globalSearch(cuid, makeContext(ROLES.STAFF), 'maple');
    expect(mocks.userService.getFilteredUsers).not.toHaveBeenCalled();
    // Vendors follow the vendor list route's permission, which base staff have
    expect(staffResult.data.results.map((r) => r.type)).toEqual([
      'property',
      'vendor',
      'lease',
      'serviceRequest',
    ]);

    jest.clearAllMocks();
    const tenantResult = await realService.globalSearch(cuid, makeContext(ROLES.TENANT), 'maple');
    expect(tenantResult.data.results).toEqual([]);
    expect(mocks.propertyService.getClientProperties).not.toHaveBeenCalled();
  });
});
