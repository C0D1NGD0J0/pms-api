import { Types } from 'mongoose';
import { UserService } from '@services/user/user.service';
import { VendorService } from '@services/vendor/vendor.service';
import { ProfileService } from '@services/profile/profile.service';
import { IUserRole, ROLES } from '@shared/constants/roles.constants';
import { InvitationService } from '@services/invitation/invitation.service';
import { BadRequestError, ConflictError, NotFoundError } from '@shared/customErrors';
import { mockQueueFactory, mockEventEmitter, mockEmailQueue } from '@tests/setup/externalMocks';
import { PropertyUnit, Invitation, Property, Profile, Client, Lease, User } from '@models/index';
import {
  PropertyUnitDAO,
  InvitationDAO,
  PropertyDAO,
  ProfileDAO,
  ClientDAO,
  LeaseDAO,
  UserDAO,
} from '@dao/index';
import {
  createTestInvitation,
  createTestAdminUser,
  clearTestDatabase,
  createTestClient,
  createTestUser,
  SeededTestData,
  seedTestData,
} from '@tests/helpers';

const mockMediaUploadService = {
  handleAvatarDeletion: jest.fn().mockResolvedValue(undefined),
  uploadFile: jest.fn().mockResolvedValue({ success: true }),
};

describe('InvitationService Integration Tests', () => {
  let invitationService: InvitationService;
  let profileService: ProfileService;
  let userService: UserService;
  let vendorService: VendorService;

  let invitationDAO: InvitationDAO;
  let userDAO: UserDAO;
  let clientDAO: ClientDAO;
  let profileDAO: ProfileDAO;
  let leaseDAO: LeaseDAO;

  const createMockContext = (cuid: string) => ({
    request: {
      params: { cuid },
      url: '/invitations',
      method: 'GET',
      path: '/invitations',
      query: {},
    },
    userAgent: {
      browser: 'Chrome',
      version: '120.0',
      os: 'MacOS',
      raw: 'test',
      isMobile: false,
      isBot: false,
    },
    langSetting: { lang: 'en', t: jest.fn((key: string) => key) },
    timing: { startTime: Date.now() },
    currentuser: { sub: new Types.ObjectId().toString() },
    service: { env: 'test' },
    source: 'WEB' as any,
    requestId: 'req-123',
    timestamp: new Date(),
  });

  beforeAll(async () => {
    invitationDAO = new InvitationDAO();
    userDAO = new UserDAO({ userModel: User });
    clientDAO = new ClientDAO({ clientModel: Client, userModel: User });
    profileDAO = new ProfileDAO({ profileModel: Profile });
    leaseDAO = new LeaseDAO({ leaseModel: Lease });

    userService = new UserService({
      maintenanceRequestDAO: {} as any,
      paymentProcessorDAO: {} as any,
      permissionService: {} as any,
      subscriptionDAO: {} as any,
      propertyUnitDAO: {} as any,
      inspectionDAO: {} as any,
      vendorService,
      propertyDAO: {} as any,
      paymentDAO: {} as any,
      userCache: {} as any,
      leaseDAO,
      userDAO,
      clientDAO,
      profileDAO,
      queueFactory: mockQueueFactory as any,
      emitterService: mockEventEmitter as any,
    } as any);

    vendorService = new VendorService({
      vendorDAO: {} as any,
      userDAO,
      profileDAO,
      queueFactory: mockQueueFactory as any,
      emitterService: mockEventEmitter as any,
    } as any);

    profileService = new ProfileService({
      s3Service: { signFileUrls: jest.fn(async (items: any[]) => items) } as any,
      paymentProcessorDAO: {} as any,
      subscriptionDAO: {} as any,
      vendorDAO: {} as any,
      leaseDAO,
      profileDAO,
      userDAO,
      clientDAO,
      authCache: { invalidateCurrentUser: jest.fn() } as any,
      userCache: { invalidateUserDetail: jest.fn().mockResolvedValue(undefined) } as any,
      emitterService: mockEventEmitter as any,
      mediaUploadService: mockMediaUploadService as any,
      vendorService,
      userService,
    });

    invitationService = new InvitationService({
      invitationCsvProcessor: {} as any,
      sseService: { broadcastToClient: jest.fn() } as any,
      invitationDAO,
      userDAO,
      clientDAO,
      profileDAO,
      queueFactory: mockQueueFactory as any,
      emitterService: mockEventEmitter as any,
      profileService,
      vendorService,
      userService,
      leaseDAO,
      subscriptionService: {} as any,
      paymentProcessorDAO: { findFirst: jest.fn().mockReturnValue(Promise.resolve(null)) } as any,
      paymentGatewayService: { createCustomer: jest.fn() } as any,
      userCache: {
        invalidateUserDetail: jest.fn().mockResolvedValue({ success: true }),
        invalidateUserLists: jest.fn().mockResolvedValue({ success: true }),
      } as any,
    });
  });

  // =========================================================================
  // WRITE TESTS - Create fresh data for each test (mutations)
  // =========================================================================
  describe('Write Operations', () => {
    let testClient: any;
    let adminUser: any;

    beforeEach(async () => {
      await clearTestDatabase();
      jest.clearAllMocks();

      // Create fresh test data for mutations
      testClient = await createTestClient();
      adminUser = await createTestAdminUser(testClient.cuid);
    });

    describe('sendInvitation', () => {
      it('should create invitation and persist to database', async () => {
        const invitationData = {
          inviteeEmail: `newuser-${Date.now()}@example.com`,
          role: IUserRole.STAFF,
          employeeInfo: { department: 'operations' },
          personalInfo: { firstName: 'John', lastName: 'Doe' },
          status: 'pending' as const,
        };

        const result = await invitationService.sendInvitation(
          adminUser._id.toString(),
          testClient.cuid,
          invitationData
        );

        // Assert: Verify result
        expect(result.success).toBe(true);
        expect(result.data.invitation).toBeDefined();
        expect(result.data.invitation.inviteeEmail).toBe(invitationData.inviteeEmail);

        // Assert: Verify data is actually in database
        const savedInvitation = await Invitation.findOne({
          inviteeEmail: invitationData.inviteeEmail,
        });
        expect(savedInvitation).not.toBeNull();
        expect(savedInvitation!.status).toBe('pending');
        expect(savedInvitation!.role).toBe(ROLES.STAFF);
        expect(savedInvitation!.clientId.toString()).toBe(testClient._id.toString());
        expect(savedInvitation!.invitedBy.toString()).toBe(adminUser._id.toString());
        expect(savedInvitation!.invitationToken).toBeDefined();
        expect(savedInvitation!.iuid).toBeDefined();

        // Assert: External email service was called
        expect(mockEmailQueue.addToEmailQueue).toHaveBeenCalledWith(
          'invitationJob',
          expect.objectContaining({
            to: invitationData.inviteeEmail,
          })
        );
      });

      it('should save draft invitation without sending email', async () => {
        const invitationData = {
          inviteeEmail: `draft-${Date.now()}@example.com`,
          role: IUserRole.MANAGER,
          personalInfo: { firstName: 'Jane', lastName: 'Smith' },
          status: 'draft' as const,
        };

        const result = await invitationService.sendInvitation(
          adminUser._id.toString(),
          testClient.cuid,
          invitationData
        );

        expect(result.success).toBe(true);

        const savedInvitation = await Invitation.findOne({
          inviteeEmail: invitationData.inviteeEmail,
        });
        expect(savedInvitation!.status).toBe('draft');
        expect(mockEmailQueue.addToEmailQueue).not.toHaveBeenCalled();
      });

      it('should prevent duplicate pending invitations for same email and client', async () => {
        const email = `duplicate-${Date.now()}@example.com`;

        await createTestInvitation(testClient, adminUser._id, {
          inviteeEmail: email,
          status: 'pending',
        });

        const invitationData = {
          inviteeEmail: email,
          role: IUserRole.STAFF,
          employeeInfo: { department: 'operations' },
          personalInfo: { firstName: 'Duplicate', lastName: 'User' },
          status: 'pending' as const,
        };

        await expect(
          invitationService.sendInvitation(
            adminUser._id.toString(),
            testClient.cuid,
            invitationData
          )
        ).rejects.toThrow(ConflictError);

        const invitations = await Invitation.find({ inviteeEmail: email });
        expect(invitations).toHaveLength(1);
      });

      it('should allow inviting same email to different clients', async () => {
        const client1 = await createTestClient();
        const client2 = await createTestClient();
        const admin1 = await createTestAdminUser(client1.cuid);
        const admin2 = await createTestAdminUser(client2.cuid);
        const email = `multi-client-${Date.now()}@example.com`;

        const invitationData = {
          inviteeEmail: email,
          role: IUserRole.STAFF,
          employeeInfo: { department: 'operations' },
          personalInfo: { firstName: 'Multi', lastName: 'Client' },
          status: 'pending' as const,
        };

        // Invite to first client
        const result1 = await invitationService.sendInvitation(
          admin1._id.toString(),
          client1.cuid,
          invitationData
        );
        expect(result1.success).toBe(true);

        // Invite SAME email to second client - should succeed
        const result2 = await invitationService.sendInvitation(
          admin2._id.toString(),
          client2.cuid,
          invitationData
        );
        expect(result2.success).toBe(true);

        // Verify TWO invitations exist
        const invitations = await Invitation.find({ inviteeEmail: email });
        expect(invitations).toHaveLength(2);

        const clientIds = invitations.map((i) => i.clientId.toString()).sort();
        expect(clientIds).toEqual([client1._id.toString(), client2._id.toString()].sort());
      });

      it('should prevent inviting existing client member', async () => {
        const client = await createTestClient();
        const adminUser = await createTestAdminUser(client.cuid);
        const existingMember = await createTestUser(client.cuid, {
          email: `existing-${Date.now()}@example.com`,
          cuids: [
            {
              cuid: client.cuid,
              roles: [ROLES.STAFF],
              isConnected: true,
              clientDisplayName: client.displayName,
            },
          ],
        });

        const invitationData = {
          inviteeEmail: existingMember.email,
          role: IUserRole.MANAGER,
          personalInfo: { firstName: 'Existing', lastName: 'Member' },
          status: 'pending' as const,
        };

        // Should throw BadRequestError (user already has access)
        await expect(
          invitationService.sendInvitation(adminUser._id.toString(), client.cuid, invitationData)
        ).rejects.toThrow();

        // No invitation should be created
        const invitations = await Invitation.find({ inviteeEmail: existingMember.email });
        expect(invitations).toHaveLength(0);
      });
    }); // End sendInvitation

    describe('unverified accounts', () => {
      it('should stop at 5 pending tenant invitations until the account is verified', async () => {
        const inviteTenant = (n: number) =>
          invitationService.sendInvitation(adminUser._id.toString(), testClient.cuid, {
            inviteeEmail: `tenant-${n}-${Date.now()}@example.com`,
            role: IUserRole.TENANT,
            personalInfo: { firstName: 'Tess', lastName: 'Tenant' },
            status: 'pending',
          } as any);

        for (let n = 1; n <= 5; n++) {
          await inviteTenant(n);
        }

        await expect(inviteTenant(6)).rejects.toThrow(BadRequestError);
        expect(await Invitation.countDocuments({ role: IUserRole.TENANT })).toBe(5);
      });
    });

    describe('owner invitations', () => {
      let propertyId: Types.ObjectId;
      let unitId: Types.ObjectId;
      const PID = 'OWNERPROP001';
      const PUID = 'OWNERUNIT005';

      const ownerInvite = (overrides: Record<string, any> = {}) => ({
        inviteeEmail: `owner-${Date.now()}@example.com`,
        role: IUserRole.OWNER,
        personalInfo: { firstName: 'Ada', lastName: 'Okafor', phoneNumber: '+2348030000000' },
        ownerInfo: { propertyId: PID, unitId: PUID, enableFacilityBilling: true },
        status: 'pending' as const,
        ...overrides,
      });

      const send = (data: Record<string, any>) =>
        invitationService.sendInvitation(adminUser._id.toString(), testClient.cuid, data as any);

      beforeEach(async () => {
        // Owner invites look up the unit they own, so the property/unit DAOs must be real
        const propertyUnitDAO = new PropertyUnitDAO({ propertyUnitModel: PropertyUnit });
        (invitationService as any).propertyUnitDAO = propertyUnitDAO;
        (invitationService as any).propertyDAO = new PropertyDAO({
          propertyModel: Property,
          propertyUnitDAO,
        });

        ({ insertedId: propertyId } = await Property.collection.insertOne({
          pid: PID,
          cuid: testClient.cuid,
          deletedAt: null,
        }));
        ({ insertedId: unitId } = await PropertyUnit.collection.insertOne({
          puid: PUID,
          cuid: testClient.cuid,
          propertyId,
          unitNumber: '5',
          deletedAt: null,
        }));
      });

      it('should keep the unit the owner owns on the invitation', async () => {
        const data = ownerInvite();

        await send(data);

        const saved = await Invitation.findOne({ inviteeEmail: data.inviteeEmail }).lean();
        expect(saved!.role).toBe(ROLES.OWNER);
        expect(saved!.metadata.ownerInfo).toEqual(data.ownerInfo);
      });

      it('should refuse an owner invite for a unit that does not exist', async () => {
        await expect(
          send(ownerInvite({ ownerInfo: { propertyId: PID, unitId: 'NOSUCHUNIT01' } }))
        ).rejects.toThrow(NotFoundError);
      });

      it('should refuse an owner invite for a unit that already has an owner', async () => {
        await PropertyUnit.collection.updateOne(
          { _id: unitId },
          { $set: { unitOwner: { user: new Types.ObjectId() } } }
        );

        await expect(send(ownerInvite())).rejects.toThrow(ConflictError);
      });

      it('should refuse a second owner invite while one is waiting for the same unit', async () => {
        await send(ownerInvite());

        await expect(
          send(ownerInvite({ inviteeEmail: `second-${Date.now()}@example.com` }))
        ).rejects.toThrow(ConflictError);
      });

      it('should link the accepting owner to the unit, only once', async () => {
        const data = ownerInvite();
        await send(data);
        const invitation = (await Invitation.findOne({ inviteeEmail: data.inviteeEmail }))!;
        const ownerUserId = new Types.ObjectId();

        await (invitationService as any).linkOwnerToUnit(testClient.cuid, invitation, ownerUserId);

        const unit = await PropertyUnit.collection.findOne({ _id: unitId });
        expect(unit!.unitOwner).toMatchObject({
          user: ownerUserId,
          name: 'Ada Okafor',
          email: data.inviteeEmail,
          phone: '+2348030000000',
        });
        // A second acceptance for the same unit can't take it over
        await expect(
          (invitationService as any).linkOwnerToUnit(
            testClient.cuid,
            invitation,
            new Types.ObjectId()
          )
        ).rejects.toThrow(ConflictError);
      });
    });

    describe('revokeInvitation', () => {
      it('should update invitation status to revoked in database', async () => {
        const invitation = await createTestInvitation(testClient, adminUser._id, {
          status: 'pending',
        });

        const result = await invitationService.revokeInvitation(
          invitation.iuid,
          adminUser._id.toString(),
          testClient.cuid,
          'Position filled'
        );

        expect(result.success).toBe(true);

        const revokedInvitation = await Invitation.findById(invitation._id);
        expect(revokedInvitation!.status).toBe('revoked');
        expect(revokedInvitation!.revokeReason).toBe('Position filled');
        expect(revokedInvitation!.revokedBy?.toString()).toBe(adminUser._id.toString());
        expect(revokedInvitation!.revokedAt).toBeDefined();
      });

      it('should not allow revoking already accepted invitation', async () => {
        const invitation = await createTestInvitation(testClient, adminUser._id, {
          status: 'accepted',
        });

        await expect(
          invitationService.revokeInvitation(
            invitation.iuid,
            adminUser._id.toString(),
            testClient.cuid
          )
        ).rejects.toThrow(BadRequestError);
      });
    });

    describe('token lookups are scoped to the URL client', () => {
      let otherClient: any;
      let invitation: any;

      beforeEach(async () => {
        otherClient = await createTestClient();
        invitation = await createTestInvitation(testClient, adminUser._id, { status: 'pending' });
      });

      it("should reject accepting a token on another client's cuid like an unknown token", async () => {
        const acceptance = {
          token: invitation.invitationToken,
          password: 'Password123!',
          confirmPassword: 'Password123!',
          location: 'Toronto',
          timeZone: 'America/Toronto',
          lang: 'en',
          termsAccepted: true,
          newsletterOptIn: false,
        } as any;

        await expect(
          invitationService.acceptInvitation(otherClient.cuid, acceptance)
        ).rejects.toThrow(BadRequestError);
        await expect(
          invitationService.acceptInvitation(otherClient.cuid, {
            ...acceptance,
            token: 'unknown-token',
          })
        ).rejects.toThrow(BadRequestError);

        const unchanged = await Invitation.findById(invitation._id);
        expect(unchanged!.status).toBe('pending');
        expect(await User.findOne({ email: invitation.inviteeEmail })).toBeNull();
      });

      it("should reject declining a token on another client's cuid like an unknown token", async () => {
        await expect(
          invitationService.declineInvitation(otherClient.cuid, {
            token: invitation.invitationToken,
          })
        ).rejects.toThrow(NotFoundError);

        const unchanged = await Invitation.findById(invitation._id);
        expect(unchanged!.status).toBe('pending');
        expect(unchanged!.invitationToken).toBe(invitation.invitationToken);
      });

      it("should decline a token on the invitation's own cuid", async () => {
        const result = await invitationService.declineInvitation(testClient.cuid, {
          token: invitation.invitationToken,
        });

        expect(result.success).toBe(true);
        const declined = await Invitation.findById(invitation._id);
        expect(declined!.status).toBe('declined');
      });

      it("should report a token validated on another client's cuid as not found", async () => {
        await expect(
          invitationService.validateInvitationByToken(otherClient.cuid, invitation.invitationToken)
        ).rejects.toThrow(NotFoundError);
      });
    });
  }); // End Write Operations

  // =========================================================================
  // READ TESTS - Use seeded data once (queries - no mutations)
  // =========================================================================
  describe('Read Operations', () => {
    let seededData: SeededTestData;

    beforeAll(async () => {
      await clearTestDatabase();
      seededData = await seedTestData();
    });

    afterAll(async () => {
      await clearTestDatabase();
    });

    describe('getInvitations', () => {
      it('should return all invitations for a client', async () => {
        // client1 has 4 invitations: pending1, pending2, declined1, revoked1
        const query = {
          cuid: seededData.clients.client1.cuid,
          page: 1,
          limit: 10,
        };

        const result = await invitationService.getInvitations(
          createMockContext(seededData.clients.client1.cuid) as any,
          query
        );

        expect(result.success).toBe(true);
        expect(result.data.items).toHaveLength(4);
        expect(result.data.pagination.total).toBe(4);
      });

      it('should filter invitations by status', async () => {
        // Filter for pending invitations only (should get 2: pending1, pending2)
        const query = {
          cuid: seededData.clients.client1.cuid,
          status: 'pending' as any,
          page: 1,
          limit: 10,
        };

        const result = await invitationService.getInvitations(
          createMockContext(seededData.clients.client1.cuid) as any,
          query
        );

        expect(result.success).toBe(true);
        expect(result.data.items).toHaveLength(2);
        expect(result.data.items.every((inv: any) => inv.status === 'pending')).toBe(true);
      });

      it('should only return invitations for specified client', async () => {
        // client1 has 4 invitations, client2 has 1 (accepted1)
        const query = {
          cuid: seededData.clients.client1.cuid,
          page: 1,
          limit: 10,
        };

        const result = await invitationService.getInvitations(
          createMockContext(seededData.clients.client1.cuid) as any,
          query
        );

        expect(result.success).toBe(true);
        expect(result.data.items).toHaveLength(4);
        expect(
          result.data.items.every(
            (inv: any) => inv.clientId.toString() === seededData.clients.client1._id.toString()
          )
        ).toBe(true);
      });
    });

    describe('getInvitationStats', () => {
      it('should return correct statistics for client invitations', async () => {
        // client1 has: 2 pending, 1 declined, 1 revoked = 4 total
        const result = await invitationService.getInvitationStats(
          seededData.clients.client1._id.toString(),
          seededData.users.admin1._id.toString()
        );

        expect(result.success).toBe(true);
        expect(result.data.total).toBe(4);
        expect(result.data.pending).toBe(2);
      });
    });
  });
});
