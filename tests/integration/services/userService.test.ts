import { Types } from 'mongoose';
import { UserService } from '@services/user/user.service';
import { ROLES } from '@shared/constants/roles.constants';
import { IBaseUserProfile } from '@interfaces/user.interface';
import { mockQueueFactory } from '@tests/setup/externalMocks';
import { VendorService } from '@services/vendor/vendor.service';
import { beforeAll, describe, expect, it } from '@jest/globals';
import { PermissionService } from '@services/permission/permission.service';
import {
  createTestTenantUser,
  createTestProperty,
  createTestLease,
} from '@tests/setup/testFactories';
import {
  MaintenanceRequest,
  PropertyUnit,
  Inspection,
  Property,
  Profile,
  Client,
  Vendor,
  Lease,
  User,
} from '@models/index';
import {
  MaintenanceRequestDAO,
  PropertyUnitDAO,
  InspectionDAO,
  PropertyDAO,
  ProfileDAO,
  ClientDAO,
  VendorDAO,
  LeaseDAO,
  UserDAO,
} from '@dao/index';

import {
  setupAllExternalMocks,
  clearTestDatabase,
  createTestClient,
  SeededTestData,
  seedTestData,
} from '../../helpers';

const setupServices = () => {
  const userDAO = new UserDAO({ userModel: User });
  const clientDAO = new ClientDAO({ clientModel: Client, userModel: User });
  const profileDAO = new ProfileDAO({ profileModel: Profile });
  const propertyUnitDAO = new PropertyUnitDAO({ propertyUnitModel: PropertyUnit });
  const propertyDAO = new PropertyDAO({ propertyModel: Property, propertyUnitDAO });
  const vendorDAO = new VendorDAO({ vendorModel: Vendor });
  const inspectionDAO = new InspectionDAO({ inspectionModel: Inspection });
  const maintenanceRequestDAO = new MaintenanceRequestDAO({
    maintenanceRequestModel: MaintenanceRequest,
  });

  const userCache = {
    getUserDetail: jest.fn().mockResolvedValue({ success: false, data: null }),
    cacheUserDetail: jest.fn().mockResolvedValue(undefined),
    getFilteredUsers: jest.fn().mockResolvedValue({ success: false, data: null }),
    saveFilteredUsers: jest.fn().mockResolvedValue(undefined),
    invalidateUserDetail: jest.fn().mockResolvedValue(undefined),
    invalidateUserLists: jest.fn().mockResolvedValue(undefined),
  } as any;

  const permissionService = new PermissionService();
  const vendorService = new VendorService({
    vendorDAO,
    clientDAO,
    userDAO,
    profileDAO,
    permissionService,
    queueFactory: mockQueueFactory as any,
    emitterService: {} as any,
  } as any);

  const userService = new UserService({
    s3Service: {
      signFileUrls: jest.fn(async (items: any[]) =>
        items.map((item) => Object.assign(item, { url: `https://signed/${item.key}` }))
      ),
    } as any,
    propertyUnitDAO,
    inspectionDAO,
    clientDAO,
    userDAO,
    propertyDAO,
    profileDAO,
    userCache,
    permissionService,
    vendorService,
    leaseDAO: { list: jest.fn().mockResolvedValue({ items: [] }) } as any,
    paymentDAO: { list: jest.fn().mockResolvedValue({ items: [] }) } as any,
    subscriptionDAO: { findFirst: jest.fn().mockResolvedValue(null) } as any,
    paymentProcessorDAO: {} as any,
    maintenanceRequestDAO,
    emitterService: { on: jest.fn(), emit: jest.fn(), off: jest.fn() } as any,
    queueFactory: { getQueue: jest.fn().mockReturnValue({ addToEmailQueue: jest.fn() }) } as any,
  });

  return { userService, userDAO, clientDAO, profileDAO, propertyDAO, vendorDAO, userCache };
};

describe('UserService Integration Tests - Read Operations', () => {
  let userService: UserService;
  let userCache: ReturnType<typeof setupServices>['userCache'];
  let seededData: SeededTestData;

  beforeAll(async () => {
    setupAllExternalMocks();
    const services = setupServices();
    userService = services.userService;
    userCache = services.userCache;
    seededData = await seedTestData();
  });
  describe('getUsersByRole', () => {
    it('should return users with specific role', async () => {
      const mockContext = {
        currentuser: {
          uid: seededData.users.admin1.uid,
          client: { cuid: seededData.clients.client1.cuid },
        },
        request: {
          params: { cuid: seededData.clients.client1.cuid },
        },
      } as any;

      const result = await userService.getUsersByRole(mockContext, ROLES.STAFF);

      expect(result.success).toBe(true);
      expect(result.data.users).toBeInstanceOf(Array);
      expect(result.data.users.length).toBeGreaterThan(0);
    });

    it('should fail with invalid role', async () => {
      const mockContext = {
        currentuser: {
          uid: seededData.users.admin1.uid,
          client: { cuid: seededData.clients.client1.cuid },
        },
        request: {
          params: { cuid: seededData.clients.client1.cuid },
        },
      } as any;

      await expect(
        userService.getUsersByRole(mockContext, 'invalid_role' as any)
      ).rejects.toThrow();
    });
  });

  describe('getFilteredUsers', () => {
    it('should return filtered users with pagination', async () => {
      const result = await userService.getFilteredUsers(
        seededData.clients.client1.cuid,
        { role: [ROLES.STAFF] },
        { limit: 10, skip: 0 }
      );

      expect(result.success).toBe(true);
      expect(result.data.items).toBeInstanceOf(Array);
      expect(result.data.pagination).toBeDefined();
      expect(result.data.pagination.total).toBeGreaterThan(0);
    });

    it('should filter by multiple roles', async () => {
      const result = await userService.getFilteredUsers(
        seededData.clients.client1.cuid,
        { role: [ROLES.STAFF, ROLES.ADMIN] },
        { limit: 20, skip: 0 }
      );

      expect(result.success).toBe(true);
      expect(result.data.items).toBeInstanceOf(Array);
    });

    it('should handle search query', async () => {
      const result = await userService.getFilteredUsers(
        seededData.clients.client1.cuid,
        { search: seededData.users.staff1.email },
        { limit: 10, skip: 0 }
      );

      expect(result.success).toBe(true);
      expect(result.data.items.length).toBeGreaterThan(0);
    });
  });

  describe('getUserStats', () => {
    it('should return user statistics for client', async () => {
      const result = await userService.getUserStats(seededData.clients.client1.cuid, {});

      expect(result.success).toBe(true);
      expect(result.data).toBeDefined();
      expect(result.data.totalFilteredUsers).toBeGreaterThan(0);
    });

    it('should return stats filtered by role', async () => {
      const result = await userService.getUserStats(seededData.clients.client1.cuid, {
        role: [ROLES.STAFF],
      });

      expect(result.success).toBe(true);
      expect(result.data).toBeDefined();
      expect(result.data.roleDistribution).toBeDefined();
    });
  });

  describe('getTenantsByClient', () => {
    it('returns signed avatar links for tenants in the list', async () => {
      const tenant = await createTestTenantUser(
        seededData.clients.client1.cuid,
        seededData.clients.client1._id
      );
      await Profile.updateOne(
        { user: tenant._id },
        {
          $set: {
            'personalInfo.avatar': {
              url: 'https://bucket.s3.amazonaws.com/profile/tenant.png',
              filename: 'tenant.png',
              key: 'profile/tenant.png',
            },
          },
        }
      );

      const result = await userService.getTenantsByClient(seededData.clients.client1.cuid, {}, {
        limit: 50,
        skip: 0,
      } as any);

      const listed = result.data.items.find((item: any) => item.uid === tenant.uid);
      expect(listed.avatar.url).toBe('https://signed/profile/tenant.png');
    });
  });

  describe('getClientUserInfo', () => {
    it('should return user details for valid user', async () => {
      const mockCurrentUser = {
        uid: seededData.users.admin1.uid,
        sub: seededData.users.admin1._id.toString(),
        client: {
          cuid: seededData.clients.client1.cuid,
          displayname: seededData.clients.client1.displayName,
          role: 'admin' as any, // Explicit string for permission matching
        },
        roles: [ROLES.ADMIN],
        _id: seededData.users.admin1._id,
        activecuid: seededData.clients.client1.cuid,
        cuids: [{ cuid: seededData.clients.client1.cuid, roles: [ROLES.ADMIN] }],
        clients: [
          {
            cuid: seededData.clients.client1.cuid,
            roles: [ROLES.ADMIN],
            isConnected: true,
          },
        ],
        profile: seededData.profiles.admin1Profile,
      } as any;

      const result = await userService.getClientUserInfo(
        seededData.clients.client1.cuid,
        seededData.users.staff1.uid,
        mockCurrentUser
      );

      expect(result.success).toBe(true);
      expect(result.data.profile).toBeDefined();
      expect((result.data.profile as unknown as IBaseUserProfile).uid).toBe(
        seededData.users.staff1.uid
      );
    });

    it('signs the avatar in the response but caches the stored url', async () => {
      const storedUrl = 'https://bucket.s3.amazonaws.com/profile/staff.png';
      await Profile.updateOne(
        { user: seededData.users.staff1._id },
        {
          $set: {
            'personalInfo.avatar': {
              url: storedUrl,
              filename: 'staff.png',
              key: 'profile/staff.png',
            },
          },
        }
      );
      const mockCurrentUser = {
        uid: seededData.users.admin1.uid,
        sub: seededData.users.admin1._id.toString(),
        client: { cuid: seededData.clients.client1.cuid, role: 'admin' as any },
        clients: [
          { cuid: seededData.clients.client1.cuid, roles: [ROLES.ADMIN], isConnected: true },
        ],
      } as any;

      // Redis stores a serialized copy at write time; snapshot it the same way
      let cached: any;
      userCache.cacheUserDetail.mockImplementationOnce(
        async (_cuid: string, _uid: string, data: any) => {
          cached = JSON.parse(JSON.stringify(data));
        }
      );

      const result = await userService.getClientUserInfo(
        seededData.clients.client1.cuid,
        seededData.users.staff1.uid,
        mockCurrentUser
      );

      expect((result.data.profile as any).avatar.url).toBe('https://signed/profile/staff.png');
      expect(cached.profile.avatar.url).toBe(storedUrl);
    });

    it('should fail when user does not exist', async () => {
      const mockCurrentUser = {
        uid: seededData.users.admin1.uid,
        sub: seededData.users.admin1._id.toString(),
        client: {
          cuid: seededData.clients.client1.cuid,
          role: ROLES.ADMIN,
        },
        roles: [ROLES.ADMIN],
        _id: seededData.users.admin1._id,
        activecuid: seededData.clients.client1.cuid,
        cuids: [{ cuid: seededData.clients.client1.cuid, roles: [ROLES.ADMIN] }],
        profile: seededData.profiles.admin1Profile,
      } as any;

      await expect(
        userService.getClientUserInfo(
          seededData.clients.client1.cuid,
          'non-existent-uid',
          mockCurrentUser
        )
      ).rejects.toThrow();
    });
  });

  describe('getUserWithClientContext', () => {
    it('should return user when exists in client context', async () => {
      const result = await userService.getUserWithClientContext(
        seededData.users.staff1._id.toString(),
        seededData.clients.client1.cuid
      );

      expect(result).toBeDefined();
      expect(result.uid).toBe(seededData.users.staff1.uid);
    });

    it('should return null with invalid userId', async () => {
      const result = await userService.getUserWithClientContext(
        'invalid-id',
        seededData.clients.client1.cuid
      );

      expect(result).toBeNull();
    });
  });

  describe('getUserDisplayName', () => {
    it('should return display name for valid user', async () => {
      const result = await userService.getUserDisplayName(
        seededData.users.staff1._id.toString(),
        seededData.clients.client1.cuid
      );

      expect(result).toBeDefined();
      expect(typeof result).toBe('string');
      expect(result).not.toBe('Unknown User');
    });

    it('should return "System" for system user', async () => {
      const result = await userService.getUserDisplayName(
        'system',
        seededData.clients.client1.cuid
      );

      expect(result).toBe('System');
    });

    it('should return "Unknown User" for invalid user', async () => {
      const result = await userService.getUserDisplayName(
        'invalid-id',
        seededData.clients.client1.cuid
      );

      expect(result).toBe('Unknown User');
    });
  });

  describe('Edge Cases', () => {
    it('getUsersByRole should return empty array when no users with role exist', async () => {
      const result = await userService.getUsersByRole(
        {
          currentuser: {
            uid: seededData.users.admin1.uid,
            client: { cuid: seededData.clients.client1.cuid },
          },
          request: { params: { cuid: seededData.clients.client1.cuid } },
        } as any,
        ROLES.VENDOR
      );

      expect(result.success).toBe(true);
      expect(result.data.users).toBeInstanceOf(Array);
    });

    it('getFilteredUsers should fail with invalid client ID', async () => {
      await expect(
        userService.getFilteredUsers(
          'invalid-cuid',
          { role: [ROLES.STAFF] },
          { limit: 10, skip: 0 }
        )
      ).rejects.toThrow();
    });

    it('getUserStats should fail with invalid client ID', async () => {
      await expect(userService.getUserStats('invalid-cuid', {})).rejects.toThrow();
    });

    it('getUserWithClientContext should return null with different client', async () => {
      const otherClient = await createTestClient();

      const result = await userService.getUserWithClientContext(
        seededData.users.staff1._id.toString(),
        otherClient.cuid
      );

      expect(result).toBeNull();
    });
  });
});

describe('UserService Integration Tests - tenants on assigned properties', () => {
  let seededData: SeededTestData;
  let userService: UserService;

  beforeAll(async () => {
    setupAllExternalMocks();
    await clearTestDatabase();
    seededData = await seedTestData();
    const services = setupServices();
    userService = services.userService;
    // Real lease lookups for this suite (the shared setup mocks leaseDAO)
    (userService as any).leaseDAO = new LeaseDAO({ leaseModel: Lease });
  });

  it('returns only tenants with an active lease on properties the staff member is assigned to', async () => {
    const { cuid, _id: clientId } = seededData.clients.client1;
    const staffId = new Types.ObjectId();
    const assignedProperty = await createTestProperty(cuid, clientId);
    const otherProperty = await createTestProperty(cuid, clientId);
    await Property.updateOne({ _id: assignedProperty._id }, { $set: { assignedStaff: [staffId] } });

    const leaseOn = async (propertyId: Types.ObjectId, status: string) => {
      const tenant = await createTestTenantUser(cuid, clientId);
      const lease = await createTestLease(propertyId, tenant._id, cuid);
      await Lease.collection.updateOne({ _id: lease._id }, { $set: { status } });
      return tenant;
    };
    const visible = await leaseOn(assignedProperty._id as Types.ObjectId, 'active');
    const otherBuilding = await leaseOn(otherProperty._id as Types.ObjectId, 'active');
    const movedOut = await leaseOn(assignedProperty._id as Types.ObjectId, 'terminated');

    const ids = await userService.getTenantIdsOnAssignedProperties(cuid, staffId.toString());

    expect(ids).toEqual([visible._id.toString()]);
    expect(ids).not.toContain(otherBuilding._id.toString());
    expect(ids).not.toContain(movedOut._id.toString());

    const list = await userService.getTenantsByClient(cuid, { userIds: ids }, {
      limit: 50,
      skip: 0,
    } as any);
    expect(list.data.items.map((item: any) => item.uid)).toEqual([visible.uid]);
  });

  it('returns nothing for staff with no assigned properties', async () => {
    const ids = await userService.getTenantIdsOnAssignedProperties(
      seededData.clients.client1.cuid,
      new Types.ObjectId().toString()
    );
    expect(ids).toEqual([]);
  });
});
