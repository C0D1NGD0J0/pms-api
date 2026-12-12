import { Types } from 'mongoose';
import { UserDAO } from '@dao/userDAO';
import { ROLES } from '@shared/constants/roles.constants';
import { LeaseStatus } from '@interfaces/lease.interface';
import { Payment, Profile, Lease, User } from '@models/index';
import { clearTestDatabase, createTestClient } from '@tests/helpers';
import {
  PaymentRecordStatus,
  PaymentRecordType,
  PaymentMethod,
} from '@interfaces/payments.interface';

describe('UserDAO Integration Tests', () => {
  let userDAO: UserDAO;

  beforeAll(async () => {
    userDAO = new UserDAO({ userModel: User });
  });
  beforeEach(async () => {
    await clearTestDatabase();
  });

  describe('getUserByUId', () => {
    it('should find user by uid', async () => {
      await User.create({
        uid: 'unique-uid-123',
        email: 'test@example.com',
        password: 'hashed',
        activecuid: 'TEST_CLIENT',
        cuids: [],
      });

      const user = await userDAO.getUserByUId('unique-uid-123');

      expect(user).not.toBeNull();
      expect(user?.email).toBe('test@example.com');
    });

    it('should return null for non-existent uid', async () => {
      const user = await userDAO.getUserByUId('non-existent');

      expect(user).toBeNull();
    });
  });

  describe('getActiveUserByEmail', () => {
    it('should find active user by email', async () => {
      await User.create({
        uid: 'uid-active',
        email: 'active@example.com',
        password: 'hashed',
        isActive: true,
        activecuid: 'TEST_CLIENT',
        cuids: [],
      });

      const user = await userDAO.getActiveUserByEmail('active@example.com');

      expect(user).not.toBeNull();
      expect(user?.isActive).toBe(true);
    });

    it('should not return inactive users', async () => {
      await User.create({
        uid: 'uid-inactive',
        email: 'inactive@example.com',
        password: 'hashed',
        isActive: false,
        activecuid: 'TEST_CLIENT',
        cuids: [],
      });

      const user = await userDAO.getActiveUserByEmail('inactive@example.com');

      expect(user).toBeNull();
    });
  });

  describe('isEmailTaken', () => {
    beforeEach(async () => {
      await User.create({
        uid: 'uid-unique-test',
        email: 'unique@example.com',
        pendingEmail: 'reserved@example.com',
        password: 'hashed',
        isActive: true,
        activecuid: 'CLIENT_1',
        cuids: [],
      });
    });

    it('matches a login email or a pending email, ignoring case and whitespace', async () => {
      expect(await userDAO.isEmailTaken(' Unique@Example.com ')).toBe(true);
      expect(await userDAO.isEmailTaken('reserved@example.com')).toBe(true);
    });

    it('is false for a new email or when the only match is the excluded user', async () => {
      const owner = await User.findOne({ uid: 'uid-unique-test' });

      expect(await userDAO.isEmailTaken('newemail@example.com')).toBe(false);
      expect(await userDAO.isEmailTaken('unique@example.com', owner!._id.toString())).toBe(false);
    });
  });

  describe('getClientTenantDetails', () => {
    let testCuid: string;
    let testTenantUid: string;
    let testTenantId: Types.ObjectId;
    let testProfileId: Types.ObjectId;

    beforeEach(async () => {
      testCuid = 'TEST_CLIENT_123';
      testTenantUid = 'TENANT_UID_123';
      testTenantId = new Types.ObjectId();
      testProfileId = new Types.ObjectId();

      // Create test tenant user
      await User.create({
        _id: testTenantId,
        uid: testTenantUid,
        email: 'tenant@example.com',
        password: 'hashed',
        isActive: true,
        activecuid: testCuid,
        cuids: [
          {
            cuid: testCuid,
            roles: ['tenant'],
            isConnected: true,
            clientDisplayName: 'Test Client',
          },
        ],
      });

      // Create test profile
      await Profile.create({
        _id: testProfileId,
        puid: `puid-user-test-${Date.now()}`,
        user: testTenantId,
        personalInfo: {
          firstName: 'Test',
          lastName: 'Tenant',
          displayName: 'Test Tenant',
          location: 'Toronto',
          phoneNumber: '+1234567890',
        },
        tenantInfo: {
          activeLeases: [],
          leaseHistory: [],
          leaseStatus: 'active',
        },
      });
    });

    // Payment history and metrics are filled in by UserService via
    // PaymentDAO.getTenantPaymentMetrics (see paymentDAO.tenantMetrics.test.ts);
    // the DAO returns placeholders only.
    it('returns placeholder payment metrics regardless of stored payments', async () => {
      await Payment.create({
        cuid: testCuid,
        tenant: testTenantId,
        pytuid: 'PAY_001',
        invoiceNumber: 'INV-001',
        baseAmount: 200000,
        processingFee: 1000,
        status: PaymentRecordStatus.PAID,
        paymentMethod: PaymentMethod.ONLINE,
        paymentType: PaymentRecordType.RENT,
        dueDate: new Date('2024-01-01'),
        paidAt: new Date('2024-01-01'),
        description: 'Rent payment',
        period: { month: 1, year: 2024 },
      });

      const tenant = await userDAO.getClientTenantDetails(testCuid, testTenantUid, ['all']);

      expect(tenant).not.toBeNull();
      expect(tenant?.tenantMetrics?.totalRentPaid).toBe(0);
      expect(tenant?.tenantMetrics?.averagePaymentDelay).toBe(0);
      expect(tenant?.tenantInfo?.paymentHistory).toEqual([]);
    });

    it('includes the paymentHistory placeholder only when payments are requested', async () => {
      const withPayments = await userDAO.getClientTenantDetails(testCuid, testTenantUid, [
        'payments',
      ]);
      expect(withPayments?.tenantInfo?.paymentHistory).toEqual([]);

      const withoutPayments = await userDAO.getClientTenantDetails(testCuid, testTenantUid, [
        'lease',
      ]);
      expect(withoutPayments).not.toBeNull();
      expect(withoutPayments?.tenantInfo?.paymentHistory).toBeUndefined();
    });

    it('should fetch lease history when requested', async () => {
      // Create test lease
      const leaseId = new Types.ObjectId();
      await Lease.create({
        _id: leaseId,
        cuid: testCuid,
        luid: 'LEASE_001',
        leaseNumber: 'L2024-001',
        tenantId: testTenantId,
        createdBy: testTenantId,
        status: LeaseStatus.ACTIVE,
        approvalStatus: 'approved' as const,
        type: 'fixed_term' as any,
        signingMethod: 'manual' as const,
        templateType: 'residential-apartment' as const,
        signedDate: new Date(),
        signatures: [
          {
            userId: testTenantId,
            signedAt: new Date(),
            role: 'tenant' as const,
            signatureMethod: 'manual' as const,
          },
        ],
        leaseDocuments: [
          {
            documentType: 'lease_agreement' as const,
            url: 'https://example.com/doc.pdf',
            uploadedAt: new Date(),
            uploadedBy: testTenantId,
            filename: 'lease.pdf',
            key: 'leases/lease.pdf',
          },
        ],
        property: {
          id: new Types.ObjectId(),
          address: '123 Test St',
          unitId: new Types.ObjectId().toString(),
        },
        fees: {
          rentAmount: 200000,
          acceptedPaymentMethod: 'e-transfer' as const,
        },
        duration: {
          startDate: new Date('2024-01-01'),
          endDate: new Date('2025-01-01'),
        },
      });

      const tenant = await userDAO.getClientTenantDetails(testCuid, testTenantUid, ['lease']);

      expect(tenant).not.toBeNull();
      expect(tenant?.tenantInfo?.leaseHistory).toBeDefined();
      expect(tenant?.tenantInfo?.leaseHistory).toHaveLength(1);
      expect(tenant?.tenantInfo?.leaseHistory?.[0]?.luid).toBe('LEASE_001');
      expect(tenant?.tenantInfo?.leaseHistory?.[0]?.leaseNumber).toBe('L2024-001');
      expect(tenant?.tenantInfo?.leaseHistory?.[0]?.rentAmount).toBe(200000);
    });
  });

  describe('getUsersByFilteredType', () => {
    const cuid = 'CLIENT_SEARCH_001';
    const otherCuid = 'OTHER_CLIENT_999';

    beforeEach(async () => {
      await User.create([
        {
          uid: 'uid-alice-001',
          email: 'alice.smith@example.com',
          password: 'hashed',
          isActive: true,
          activecuid: cuid,
          cuids: [
            { cuid, roles: [ROLES.STAFF], isConnected: true, clientDisplayName: 'Test Client' },
          ],
        },
        {
          uid: 'uid-bob-001',
          email: 'bob.jones@example.com',
          password: 'hashed',
          isActive: true,
          activecuid: cuid,
          cuids: [
            { cuid, roles: [ROLES.STAFF], isConnected: true, clientDisplayName: 'Test Client' },
          ],
        },
        {
          uid: 'uid-carol-001',
          email: 'carol.adams@example.com',
          password: 'hashed',
          isActive: true,
          activecuid: cuid,
          cuids: [
            { cuid, roles: [ROLES.MANAGER], isConnected: true, clientDisplayName: 'Test Client' },
          ],
        },
        {
          uid: 'uid-alice-other',
          email: 'alice.other@example.com',
          password: 'hashed',
          isActive: true,
          activecuid: otherCuid,
          cuids: [
            {
              cuid: otherCuid,
              roles: [ROLES.STAFF],
              isConnected: true,
              clientDisplayName: 'Other Client',
            },
          ],
        },
      ]);
    });

    it('should filter by partial email match', async () => {
      const result = await userDAO.getUsersByFilteredType(
        cuid,
        { search: 'alice.smith' },
        { limit: 10 }
      );

      expect(result.items).toHaveLength(1);
      expect(result.items[0].email).toBe('alice.smith@example.com');
    });

    it('should return users matching search by email', async () => {
      const result = await userDAO.getUsersByFilteredType(
        cuid,
        { search: 'bob.jones' },
        { limit: 10 }
      );

      expect(result.items).toHaveLength(1);
      expect(result.items[0].email).toBe('bob.jones@example.com');
    });

    it('should scope search results to the given cuid', async () => {
      // 'alice' matches both alice.smith@... (cuid) and alice.other@... (otherCuid) via email
      // only the one in `cuid` should be returned
      const result = await userDAO.getUsersByFilteredType(cuid, { search: 'alice' }, { limit: 10 });

      expect(result.items).toHaveLength(1);
      expect(result.items[0].uid).toBe('uid-alice-001');
    });

    it('should return all users when search is omitted', async () => {
      const result = await userDAO.getUsersByFilteredType(cuid, {}, { limit: 10 });

      expect(result.items).toHaveLength(3);
    });

    it('should return no results for a non-matching search term', async () => {
      const result = await userDAO.getUsersByFilteredType(
        cuid,
        { search: 'zzznomatch' },
        { limit: 10 }
      );

      expect(result.items).toHaveLength(0);
    });

    it('should match users by profile name rather than User fields', async () => {
      const bob = await User.findOne({ uid: 'uid-bob-001' });
      await Profile.create({
        puid: 'puid-bob-search',
        user: bob!._id,
        personalInfo: {
          firstName: 'Roberto',
          lastName: 'Jonesy',
          displayName: 'Roberto Jonesy',
          location: 'Toronto',
          phoneNumber: '+15550001111',
        },
      });

      const byFirstName = await userDAO.getUsersByFilteredType(
        cuid,
        { search: 'roberto' },
        { limit: 10 }
      );
      const byFullName = await userDAO.getUsersByFilteredType(
        cuid,
        { search: 'Roberto Jonesy' },
        { limit: 10 }
      );
      const byPhone = await userDAO.getUsersByFilteredType(
        cuid,
        { search: '5550001111' },
        { limit: 10 }
      );

      expect(byFirstName.items.map((u: any) => u.uid)).toEqual(['uid-bob-001']);
      expect(byFullName.items.map((u: any) => u.uid)).toEqual(['uid-bob-001']);
      expect(byPhone.items.map((u: any) => u.uid)).toEqual(['uid-bob-001']);
    });

    it('should treat regex characters in the search term literally', async () => {
      const result = await userDAO.getUsersByFilteredType(cuid, { search: '.*' }, { limit: 10 });

      expect(result.items).toHaveLength(0);
    });
  });

  describe('clearOnboardingFlag', () => {
    it('should set requiresOnboarding to false for the given cuid', async () => {
      const client = await createTestClient();
      const user = await User.create({
        uid: `uid-onboarding-${Date.now()}`,
        email: `onboarding-${Date.now()}@example.com`,
        password: '$2b$10$hashedPasswordForTesting',
        isActive: true,
        activecuid: client.cuid,
        cuids: [
          {
            cuid: client.cuid,
            roles: [ROLES.STAFF],
            isConnected: true,
            requiresOnboarding: true,
            clientDisplayName: client.displayName,
          },
        ],
      });

      await userDAO.clearOnboardingFlag(user._id.toString(), client.cuid);

      const updated = await User.findById(user._id);
      const cuidEntry = updated!.cuids.find((c) => c.cuid === client.cuid);
      expect(cuidEntry!.requiresOnboarding).toBe(false);
    });

    it('should not affect other cuid entries', async () => {
      const client1 = await createTestClient();
      const client2 = await createTestClient();
      const user = await User.create({
        uid: `uid-multi-onboard-${Date.now()}`,
        email: `multi-onboard-${Date.now()}@example.com`,
        password: '$2b$10$hashedPasswordForTesting',
        isActive: true,
        activecuid: client1.cuid,
        cuids: [
          {
            cuid: client1.cuid,
            roles: [ROLES.STAFF],
            isConnected: true,
            requiresOnboarding: true,
            clientDisplayName: client1.displayName,
          },
          {
            cuid: client2.cuid,
            roles: [ROLES.STAFF],
            isConnected: true,
            requiresOnboarding: true,
            clientDisplayName: client2.displayName,
          },
        ],
      });

      await userDAO.clearOnboardingFlag(user._id.toString(), client1.cuid);

      const updated = await User.findById(user._id);
      const entry1 = updated!.cuids.find((c) => c.cuid === client1.cuid);
      const entry2 = updated!.cuids.find((c) => c.cuid === client2.cuid);
      expect(entry1!.requiresOnboarding).toBe(false);
      expect(entry2!.requiresOnboarding).toBe(true); // untouched
    });
  });

  describe('addUserToClient — dual-role / primaryRole', () => {
    it('sets primaryRole to the role when adding a brand-new cuid connection', async () => {
      const client = await createTestClient();
      const user = await User.create({
        uid: `uid-addclient-new-${Date.now()}`,
        email: `addclient-new-${Date.now()}@example.com`,
        password: '$2b$10$hashedPasswordForTesting',
        isActive: true,
        activecuid: client.cuid,
        cuids: [],
      });

      await userDAO.addUserToClient(user._id.toString(), ROLES.TENANT, {
        cuid: client.cuid,
        clientDisplayName: client.displayName,
        id: client._id.toString(),
      });

      const updated = await User.findById(user._id);
      const entry = updated!.cuids.find((c) => c.cuid === client.cuid);
      expect(entry).toBeDefined();
      expect(entry!.roles).toContain(ROLES.TENANT);
      expect(entry!.primaryRole).toBe(ROLES.TENANT);
    });

    it('keeps primaryRole as the higher-privilege role when a lower role is added second', async () => {
      const client = await createTestClient();
      const user = await User.create({
        uid: `uid-dual-low-${Date.now()}`,
        email: `dual-low-${Date.now()}@example.com`,
        password: '$2b$10$hashedPasswordForTesting',
        isActive: true,
        activecuid: client.cuid,
        cuids: [
          {
            cuid: client.cuid,
            roles: [ROLES.STAFF],
            primaryRole: ROLES.STAFF,
            isConnected: true,
            clientDisplayName: client.displayName,
          },
        ],
      });

      await userDAO.addUserToClient(user._id.toString(), ROLES.TENANT, {
        cuid: client.cuid,
        clientDisplayName: client.displayName,
        id: client._id.toString(),
      });

      const updated = await User.findById(user._id);
      const entry = updated!.cuids.find((c) => c.cuid === client.cuid);
      expect(entry!.roles).toContain(ROLES.STAFF);
      expect(entry!.roles).toContain(ROLES.TENANT);
      // staff (index 3) > tenant (index 4) → staff wins
      expect(entry!.primaryRole).toBe(ROLES.STAFF);
    });

    it('upgrades primaryRole when a higher-privilege role is added second', async () => {
      const client = await createTestClient();
      // User was added as tenant first
      const user = await User.create({
        uid: `uid-dual-high-${Date.now()}`,
        email: `dual-high-${Date.now()}@example.com`,
        password: '$2b$10$hashedPasswordForTesting',
        isActive: true,
        activecuid: client.cuid,
        cuids: [
          {
            cuid: client.cuid,
            roles: [ROLES.TENANT],
            primaryRole: ROLES.TENANT,
            isConnected: true,
            clientDisplayName: client.displayName,
          },
        ],
      });

      await userDAO.addUserToClient(user._id.toString(), ROLES.STAFF, {
        cuid: client.cuid,
        clientDisplayName: client.displayName,
        id: client._id.toString(),
      });

      const updated = await User.findById(user._id);
      const entry = updated!.cuids.find((c) => c.cuid === client.cuid);
      expect(entry!.roles).toContain(ROLES.TENANT);
      expect(entry!.roles).toContain(ROLES.STAFF);
      // staff has higher privilege than tenant → staff wins
      expect(entry!.primaryRole).toBe(ROLES.STAFF);
    });

    it('does not duplicate roles when the same role is added twice', async () => {
      const client = await createTestClient();
      const user = await User.create({
        uid: `uid-dedup-${Date.now()}`,
        email: `dedup-${Date.now()}@example.com`,
        password: '$2b$10$hashedPasswordForTesting',
        isActive: true,
        activecuid: client.cuid,
        cuids: [
          {
            cuid: client.cuid,
            roles: [ROLES.STAFF],
            primaryRole: ROLES.STAFF,
            isConnected: true,
            clientDisplayName: client.displayName,
          },
        ],
      });

      await userDAO.addUserToClient(user._id.toString(), ROLES.STAFF, {
        cuid: client.cuid,
        clientDisplayName: client.displayName,
        id: client._id.toString(),
      });

      const updated = await User.findById(user._id);
      const entry = updated!.cuids.find((c) => c.cuid === client.cuid);
      const staffCount = entry!.roles.filter((r) => r === ROLES.STAFF).length;
      expect(staffCount).toBe(1);
      expect(entry!.primaryRole).toBe(ROLES.STAFF);
    });
  });

  describe('getTenantsByClient', () => {
    const cuid = 'CLIENT_TENANT_SEARCH_001';

    beforeEach(async () => {
      await User.create([
        {
          uid: 'uid-tenant-alice',
          email: 'alice.tenant@example.com',
          password: 'hashed',
          isActive: true,
          activecuid: cuid,
          cuids: [
            { cuid, roles: [ROLES.TENANT], isConnected: true, clientDisplayName: 'Test Client' },
          ],
        },
        {
          uid: 'uid-tenant-bob',
          email: 'bob.tenant@example.com',
          password: 'hashed',
          isActive: true,
          activecuid: cuid,
          cuids: [
            { cuid, roles: [ROLES.TENANT], isConnected: true, clientDisplayName: 'Test Client' },
          ],
        },
        {
          uid: 'uid-staff-dave',
          email: 'dave.staff@example.com',
          password: 'hashed',
          isActive: true,
          activecuid: cuid,
          cuids: [
            { cuid, roles: [ROLES.STAFF], isConnected: true, clientDisplayName: 'Test Client' },
          ],
        },
      ]);
    });

    it('should filter tenants by partial email match', async () => {
      const result = await userDAO.getTenantsByClient(
        cuid,
        { search: 'alice.tenant' },
        { limit: 10 }
      );

      expect(result.items).toHaveLength(1);
      expect(result.items[0].email).toBe('alice.tenant@example.com');
    });

    it('should return multiple tenants matching the same search term', async () => {
      // 'tenant' appears in both alice.tenant@ and bob.tenant@ emails
      const result = await userDAO.getTenantsByClient(cuid, { search: 'tenant' }, { limit: 10 });

      expect(result.items).toHaveLength(2);
    });

    it('should not return non-tenant users when searching', async () => {
      // Dave is staff, not a tenant — should never appear in tenant search
      const result = await userDAO.getTenantsByClient(cuid, { search: 'Dave' }, { limit: 10 });

      expect(result.items).toHaveLength(0);
    });

    it('should match tenants by profile first and last name', async () => {
      const alice = await User.findOne({ uid: 'uid-tenant-alice' });
      await Profile.create({
        puid: 'puid-alice-tenant-search',
        user: alice!._id,
        personalInfo: {
          firstName: 'Alicia',
          lastName: 'Keyes',
          displayName: 'Alicia Keyes',
          location: 'Toronto',
        },
      });

      const byLastName = await userDAO.getTenantsByClient(cuid, { search: 'keyes' }, { limit: 10 });

      expect(byLastName.items).toHaveLength(1);
      expect(byLastName.items[0].email).toBe('alice.tenant@example.com');
    });

    it('should return all tenants when search is omitted', async () => {
      const result = await userDAO.getTenantsByClient(cuid, {}, { limit: 10 });

      expect(result.items).toHaveLength(2);
    });

    it('should not list a user who is a tenant only in another client', async () => {
      // Erin is staff here but a tenant elsewhere — the tenant role must belong to THIS client
      await User.create({
        uid: 'uid-staff-erin',
        email: 'erin.staff@example.com',
        password: 'hashed',
        isActive: true,
        activecuid: cuid,
        cuids: [
          { cuid, roles: [ROLES.STAFF], isConnected: true, clientDisplayName: 'Test Client' },
          {
            cuid: 'OTHER_CLIENT',
            roles: [ROLES.TENANT],
            isConnected: true,
            clientDisplayName: 'Other Client',
          },
        ],
      });

      const result = await userDAO.getTenantsByClient(cuid, {}, { limit: 10 });

      expect(result.items.map((u: any) => u.email)).not.toContain('erin.staff@example.com');
      expect(result.items).toHaveLength(2);
    });

    it('should not list unit owners as tenants', async () => {
      await User.create({
        uid: 'uid-owner-olu',
        email: 'olu.owner@example.com',
        password: 'hashed',
        isActive: true,
        activecuid: cuid,
        cuids: [
          { cuid, roles: [ROLES.OWNER], isConnected: true, clientDisplayName: 'Test Client' },
        ],
      });

      const result = await userDAO.getTenantsByClient(cuid, {}, { limit: 10 });

      expect(result.items).toHaveLength(2);
    });

    it('should return no results for a non-matching search term', async () => {
      const result = await userDAO.getTenantsByClient(
        cuid,
        { search: 'zzznomatch' },
        { limit: 10 }
      );

      expect(result.items).toHaveLength(0);
    });
  });

  describe('createUserFromInvitation', () => {
    it('should set requiresOnboarding to true on the cuid entry for a tenant invite', async () => {
      const client = await createTestClient();
      const invitation = {
        role: ROLES.TENANT,
        inviteeEmail: `invite-tenant-${Date.now()}@example.com`,
      } as any;
      const userData = { password: '$2b$10$hashedPasswordForTesting' };

      const user = await userDAO.createUserFromInvitation(
        { cuid: client.cuid, displayName: client.displayName },
        invitation,
        userData
      );

      const cuidEntry = user.cuids.find((c) => c.cuid === client.cuid);
      expect(cuidEntry).toBeDefined();
      expect(cuidEntry!.requiresOnboarding).toBe(true);
    });

    it('should set requiresOnboarding to true for all invited roles', async () => {
      const client = await createTestClient();

      for (const role of [ROLES.STAFF, ROLES.MANAGER, ROLES.VENDOR]) {
        const invitation = {
          role,
          inviteeEmail: `invite-${role}-${Date.now()}@example.com`,
        } as any;
        const user = await userDAO.createUserFromInvitation(
          { cuid: client.cuid, displayName: client.displayName },
          invitation,
          { password: '$2b$10$hashedPasswordForTesting' }
        );
        const entry = user.cuids.find((c) => c.cuid === client.cuid);
        expect(entry!.requiresOnboarding).toBe(true);
      }
    });
  });

  describe('addUserToClient — requiresOnboarding on new connection', () => {
    it('sets requiresOnboarding to true when adding a brand-new cuid connection', async () => {
      const client = await createTestClient();
      const user = await User.create({
        uid: `uid-onboard-new-${Date.now()}`,
        email: `onboard-new-${Date.now()}@example.com`,
        password: '$2b$10$hashedPasswordForTesting',
        isActive: true,
        activecuid: client.cuid,
        cuids: [],
      });

      await userDAO.addUserToClient(user._id.toString(), ROLES.TENANT, {
        cuid: client.cuid,
        clientDisplayName: client.displayName,
        id: client._id.toString(),
      });

      const updated = await User.findById(user._id);
      const entry = updated!.cuids.find((c) => c.cuid === client.cuid);
      expect(entry).toBeDefined();
      expect(entry!.requiresOnboarding).toBe(true);
    });

    it('does not overwrite requiresOnboarding when updating an existing connection', async () => {
      // Existing connection — user has already been onboarded (requiresOnboarding: false)
      const client = await createTestClient();
      const user = await User.create({
        uid: `uid-onboard-exist-${Date.now()}`,
        email: `onboard-exist-${Date.now()}@example.com`,
        password: '$2b$10$hashedPasswordForTesting',
        isActive: true,
        activecuid: client.cuid,
        cuids: [
          {
            cuid: client.cuid,
            roles: [ROLES.TENANT],
            primaryRole: ROLES.TENANT,
            isConnected: true,
            clientDisplayName: client.displayName,
            requiresOnboarding: false,
          },
        ],
      });

      // Adding the same role again — hits the "existing connection" branch
      await userDAO.addUserToClient(user._id.toString(), ROLES.TENANT, {
        cuid: client.cuid,
        clientDisplayName: client.displayName,
        id: client._id.toString(),
      });

      const updated = await User.findById(user._id);
      const entry = updated!.cuids.find((c) => c.cuid === client.cuid);
      // requiresOnboarding must NOT be reset to true for an existing connection
      expect(entry!.requiresOnboarding).toBe(false);
    });
  });

  describe('getTenantStats', () => {
    const cuid = 'CLIENT_TENANT_STATS_001';

    const createTenant = (uid: string) =>
      User.create({
        uid,
        email: `${uid}@example.com`,
        password: 'hashed',
        isActive: true,
        activecuid: cuid,
        cuids: [{ cuid, roles: [ROLES.TENANT], isConnected: true, clientDisplayName: 'Test' }],
      });

    it('averages active-lease rent in whole cents and counts tenants without a lease', async () => {
      const [first, second] = await Promise.all([
        createTenant('uid-stats-1'),
        createTenant('uid-stats-2'),
        createTenant('uid-stats-3'), // no lease
      ]);
      // Raw inserts: the pipeline only reads tenantId, status and fees.rentAmount
      // (luid and leaseNumber are unique indexes)
      const activeLease = (tenantId: Types.ObjectId, rentAmount: number, n: number) => ({
        luid: `L-STATS-${n}`,
        leaseNumber: `LN-STATS-${n}`,
        tenantId,
        status: 'active',
        fees: { rentAmount },
      });
      await Lease.collection.insertMany([
        activeLease(first._id as Types.ObjectId, 100000, 1),
        activeLease(second._id as Types.ObjectId, 100001, 2),
      ]);

      const stats = await userDAO.getTenantStats(cuid);

      expect(stats.total).toBe(3);
      expect(stats.activeLeases).toBe(2);
      expect(stats.averageRent).toBe(100001); // 100000.5 rounded
    });

    it('returns an averageRent of 0 when no tenant has an active lease', async () => {
      await createTenant('uid-stats-4');

      const stats = await userDAO.getTenantStats(cuid);

      expect(stats.averageRent).toBe(0);
    });
  });
});
