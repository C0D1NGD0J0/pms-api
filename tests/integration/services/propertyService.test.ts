import { Types } from 'mongoose';
import { PropertyCache } from '@caching/property.cache';
import { LeaseStatus } from '@interfaces/lease.interface';
import { EventTypes } from '@interfaces/events.interface';
import { ROLES } from '@shared/constants/roles.constants';
import { EmployeeDepartment } from '@interfaces/profile.interface';
import { PropertyService } from '@services/property/property.service';
import { PermissionService } from '@services/permission/permission.service';
import { PropertyApprovalStatusEnum } from '@interfaces/property.interface';
import { PropertyStatsService } from '@services/property/propertyStats.service';
import { mockQueueFactory, mockEventEmitter } from '@tests/setup/externalMocks';
import { PropertyUnit, Property, Profile, Client, Lease, User } from '@models/index';
import { PropertyApprovalService } from '@services/property/propertyApproval.service';
import { PropertyUnitDAO, PropertyDAO, ProfileDAO, ClientDAO, LeaseDAO, UserDAO } from '@dao/index';
import {
  ValidationRequestError,
  BadRequestError,
  ForbiddenError,
  NotFoundError,
} from '@shared/customErrors';
import {
  createTestPropertyUnit,
  createTestProperty,
  clearTestDatabase,
  createTestProfile,
  createTestClient,
  createTestUser,
  SeededTestData,
} from '@tests/helpers';

// Mock only external services
const mockMediaUploadService = {
  handleMediaDeletion: jest.fn().mockResolvedValue(undefined),
  handleAvatarDeletion: jest.fn().mockResolvedValue(undefined),
  uploadFile: jest.fn().mockResolvedValue({ success: true }),
  uploadRequestFiles: jest.fn().mockResolvedValue([]),
  removeUploadedFiles: jest.fn().mockResolvedValue(undefined),
} as any;

const mockGeoCoderService = {
  // Address lookups default to "provider down" — saves still go through without a location
  parseLocation: jest.fn().mockResolvedValue({ success: false, data: null, reason: 'unavailable' }),
  geocode: jest.fn().mockResolvedValue({
    success: true,
    data: {
      latitude: 40.7128,
      longitude: -74.006,
      formattedAddress: '123 Test St, New York, NY 10001',
    },
  }),
} as any;

const mockNotificationService = {
  handlePropertyUpdateNotifications: jest.fn().mockResolvedValue({ success: true }),
  notifyPendingChangesOverridden: jest.fn().mockResolvedValue({ success: true }),
  notifyApprovalDecision: jest.fn().mockResolvedValue({ success: true }),
  archiveNotificationsForProperties: jest.fn().mockResolvedValue(undefined),
} as any;

const mockPropertyCache = {
  cacheProperty: jest.fn().mockResolvedValue({ success: true }),
  getClientProperties: jest.fn().mockResolvedValue({ success: false }),
  saveClientProperties: jest.fn().mockResolvedValue({ success: true }),
  invalidateProperty: jest.fn().mockResolvedValue({ success: true }),
  invalidatePropertyLists: jest.fn().mockResolvedValue({ success: true }),
  invalidatePropertyDetail: jest.fn().mockResolvedValue({ success: true }),
  invalidateAllPropertyDetails: jest.fn().mockResolvedValue({ success: true }),
  invalidateLeaseableProperties: jest.fn().mockResolvedValue({ success: true }),
  getLeaseableProperties: jest.fn().mockResolvedValue({ success: false }),
  cacheLeaseableProperties: jest.fn().mockResolvedValue({ success: true }),
} as any;

const mockPropertyCsvProcessor = {
  validateCsv: jest.fn().mockResolvedValue({ success: true }),
  processCsv: jest.fn().mockResolvedValue({ success: true }),
} as any;

// Remove mock services - we'll use real ones

describe('PropertyService Integration Tests', () => {
  let propertyService: PropertyService;
  let propertyApprovalService: PropertyApprovalService;
  let propertyStatsService: PropertyStatsService;
  let propertyCache: PropertyCache;

  let propertyDAO: PropertyDAO;
  let propertyUnitDAO: PropertyUnitDAO;
  let clientDAO: ClientDAO;
  let profileDAO: ProfileDAO;
  let userDAO: UserDAO;
  let leaseDAO: LeaseDAO;

  const createMockContext = (cuid: string, userId: string, role: string = ROLES.ADMIN) => ({
    request: {
      params: { cuid },
      url: '/properties',
      method: 'POST',
      path: '/properties',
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
    currentuser: {
      sub: userId,
      displayName: 'Test User',
      fullname: 'Test User',
      client: { cuid, role },
    },
    service: { env: 'test' },
    source: 'WEB' as any,
    requestId: 'req-123',
    timestamp: new Date(),
  });

  beforeAll(async () => {
    // Initialize real DAOs (order matters for dependencies)
    propertyUnitDAO = new PropertyUnitDAO({ propertyUnitModel: PropertyUnit });
    propertyDAO = new PropertyDAO({ propertyModel: Property, propertyUnitDAO });
    clientDAO = new ClientDAO({ clientModel: Client, userModel: User });
    profileDAO = new ProfileDAO({ profileModel: Profile });
    userDAO = new UserDAO({ userModel: User });
    leaseDAO = new LeaseDAO({ leaseModel: Lease });

    // Use mock PropertyCache (PropertyCache requires redisService)
    propertyCache = mockPropertyCache;

    // Initialize real extracted services
    propertyApprovalService = new PropertyApprovalService({
      geoCoderService: mockGeoCoderService as any,
      leaseDAO,
      propertyDAO,
      propertyUnitDAO,
      mediaUploadService: mockMediaUploadService as any,
      propertyCache,
      notificationService: mockNotificationService,
    });

    propertyStatsService = new PropertyStatsService({
      propertyUnitDAO,
      propertyDAO,
    });

    // Initialize PropertyService with real DAOs and real extracted services
    propertyService = new PropertyService({
      s3Service: {
        signFileUrls: jest.fn(async (items: any) => items),
        getSignedUrl: jest.fn(),
      } as any,
      propertyVerificationService: {} as any,
      propertyDAO,
      propertyUnitDAO,
      clientDAO,
      profileDAO,
      userDAO,
      leaseDAO,
      queueFactory: mockQueueFactory as any,
      propertyCache,
      emitterService: mockEventEmitter as any,
      geoCoderService: mockGeoCoderService,
      propertyCsvProcessor: mockPropertyCsvProcessor,
      mediaUploadService: mockMediaUploadService,
      propertyApprovalService,
      propertyStatsService,
      notificationService: mockNotificationService,
      permissionService: new PermissionService(),
      subscriptionDAO: {
        findFirst: jest.fn().mockResolvedValue({
          planName: 'growth',
          client: new Types.ObjectId(),
          resourceTracker: { propertyCount: 0, unitCount: 0, seatCount: 0 },
        }),
        updateResourceCount: jest.fn().mockResolvedValue(true),
      } as any,
      paymentDAO: {} as any,
      maintenanceRequestDAO: {} as any,
      inspectionDAO: {} as any,
    });
  });
  // =========================================================================
  // WRITE TESTS - Create fresh data for each test (mutations)
  // =========================================================================
  describe('Write Operations', () => {
    let testClient: any;
    let adminUser: any;
    let staffUser: any;

    beforeEach(async () => {
      await clearTestDatabase();
      jest.clearAllMocks();

      // Create fresh test data for mutations
      testClient = await createTestClient();
      adminUser = await createTestUser(testClient.cuid, {
        roles: [ROLES.ADMIN],
        email: `admin-${Date.now()}@test.com`,
      });

      // Create staff user with Operations department
      staffUser = await createTestUser(testClient.cuid, {
        roles: [ROLES.STAFF],
        email: `staff-${Date.now()}@test.com`,
      });
      // Create profile with Operations department
      const staffProfile = await createTestProfile(staffUser._id, testClient._id, {
        type: 'employee',
      });
      // Update profile to add department info
      await Profile.findByIdAndUpdate(staffProfile._id, {
        $set: {
          employeeInfo: {
            department: 'operations', // Must match EmployeeDepartment enum value
            jobTitle: 'Property Manager',
          },
        },
      });
    });

    describe('addProperty', () => {
      it('refuses a role that cannot add properties with ForbiddenError (403)', async () => {
        const ctx = createMockContext(testClient.cuid, adminUser._id.toString(), ROLES.TENANT);

        await expect(
          propertyService.addProperty(ctx as any, { name: 'Not allowed' } as any)
        ).rejects.toThrow(ForbiddenError);
      });

      it('answers NotFoundError for an account that does not exist', async () => {
        const ctx = createMockContext('NO_SUCH_CLIENT', adminUser._id.toString(), ROLES.ADMIN);

        await expect(
          propertyService.addProperty(ctx as any, { name: 'Nowhere' } as any)
        ).rejects.toThrow(NotFoundError);
      });

      it('should create property and persist to database (admin auto-approved)', async () => {
        const propertyData = {
          name: `Test Property ${Date.now()}`,
          propertyType: 'apartment' as const,
          maxAllowedUnits: 10,
          fullAddress: '123 Main St, New York, NY 10001',
          address: {
            street: '123 Main St',
            city: 'New York',
            state: 'NY',
            postCode: '10001',
            country: 'USA',
            fullAddress: '123 Main St, New York, NY 10001',
          },
          description: {
            text: 'Test apartment property for integration testing',
          },
          specifications: {
            totalArea: 5000,
          },
          fees: {
            rentAmount: '850',
            currency: 'USD',
          },
          occupancyStatus: 'vacant' as const,
          computedLocation: {
            type: 'Point',
            coordinates: [-74.006, 40.7128], // [longitude, latitude]
          },
        };

        const ctx = createMockContext(testClient.cuid, adminUser._id.toString(), ROLES.ADMIN);

        try {
          const result = await propertyService.addProperty(ctx as any, propertyData as any);

          // Assert: Verify result
          expect(result.success).toBe(true);
          expect(result.data).toBeDefined();
          expect(result.data.name).toBe(propertyData.name);
          expect(result.data.approvalStatus).toBe(PropertyApprovalStatusEnum.APPROVED);

          // Assert: Verify data is actually in database
          const savedProperty = await Property.findOne({ pid: result.data.pid });
          expect(savedProperty).not.toBeNull();
          expect(savedProperty!.cuid).toBe(testClient.cuid);
          expect(savedProperty!.name).toBe(propertyData.name);
          expect(savedProperty!.propertyType).toBe('apartment');
          expect(savedProperty!.approvalStatus).toBe('approved');
          expect(savedProperty!.createdBy.toString()).toBe(adminUser._id.toString());

          // Assert: Cache was updated
          expect(mockPropertyCache.cacheProperty).toHaveBeenCalledWith(
            testClient.cuid,
            savedProperty!.id,
            expect.any(Object)
          );
        } catch (error: any) {
          // Log validation errors for debugging
          if (error.errorInfo) {
            console.error('Validation errors:', JSON.stringify(error.errorInfo, null, 2));
          }
          throw error;
        }
      });

      describe('ownership verification on creation', () => {
        const propertyWithOwner = (ownerType: string, street: string) => ({
          name: `Verification Property ${Date.now()}`,
          propertyType: 'apartment' as const,
          maxAllowedUnits: 10,
          fullAddress: `${street}, New York, NY 10001`,
          address: {
            street,
            city: 'New York',
            state: 'NY',
            postCode: '10001',
            country: 'USA',
            fullAddress: `${street}, New York, NY 10001`,
          },
          description: { text: 'Property for the ownership verification tests' },
          specifications: { totalArea: 5000 },
          fees: { rentAmount: '850', currency: 'USD' },
          occupancyStatus: 'vacant' as const,
          computedLocation: { type: 'Point', coordinates: [-74.006, 40.7128] },
          owner: { type: ownerType },
        });

        it('verifies a company-owned property an admin adds, and records why', async () => {
          const ctx = createMockContext(testClient.cuid, adminUser._id.toString(), ROLES.ADMIN);

          const result = await propertyService.addProperty(
            ctx as any,
            propertyWithOwner('company_owned', '10 Verified Way') as any
          );

          const saved = await Property.findOne({ pid: result.data.pid })
            .select('+verificationDetails')
            .lean();
          expect(saved!.verificationStatus).toBe('verified');
          expect(saved!.verificationDetails).toEqual([
            expect.objectContaining({
              action: 'verified',
              notes: expect.stringContaining('Auto-verified'),
            }),
          ]);
          expect(String(saved!.verificationDetails![0].actor)).toBe(adminUser._id.toString());
        });

        it('leaves an externally owned property for an ownership review', async () => {
          const ctx = createMockContext(testClient.cuid, adminUser._id.toString(), ROLES.ADMIN);

          const result = await propertyService.addProperty(
            ctx as any,
            propertyWithOwner('external_owner', '20 Review Road') as any
          );

          const saved = await Property.findOne({ pid: result.data.pid })
            .select('+verificationDetails')
            .lean();
          expect(saved!.verificationStatus).toBe('unverified');
          expect(saved!.verificationDetails ?? []).toHaveLength(0);
        });
      });

      describe('with uploaded files', () => {
        const newPropertyData = () => ({
          name: `Uploads Property ${Date.now()}`,
          propertyType: 'apartment' as const,
          maxAllowedUnits: 10,
          fullAddress: `${Date.now()} Upload Ave, New York, NY 10001`,
          address: {
            street: 'Upload Ave',
            city: 'New York',
            state: 'NY',
            postCode: '10001',
            country: 'USA',
            fullAddress: `${Date.now()} Upload Ave, New York, NY 10001`,
          },
          description: { text: 'Property created with photos and a deed' },
          specifications: { totalArea: 5000 },
          fees: { rentAmount: '850', currency: 'USD' },
          occupancyStatus: 'vacant' as const,
        });
        const scannedFiles = [
          { fieldName: 'images[0].file', path: '/tmp/front.png' },
          { fieldName: 'documents[0].file', path: '/tmp/deed.pdf', documentType: 'deed' },
        ] as any;
        const uploadsFor = (pid: string) => [
          {
            fieldName: 'images[0]',
            resourceId: pid,
            resourceName: 'property',
            publicuid: pid,
            filename: 'front.png',
            key: `property/${pid}/front.png`,
            url: `https://s3.test/property/${pid}/front.png`,
            mediatype: 'image' as const,
          },
          {
            fieldName: 'documents[0]',
            resourceId: pid,
            resourceName: 'property',
            publicuid: pid,
            filename: 'deed.pdf',
            documentType: 'deed',
            key: `property/${pid}/deed.pdf`,
            url: `https://s3.test/property/${pid}/deed.pdf`,
            mediatype: 'document' as const,
          },
        ];

        it('saves the uploaded media with the new property in one write', async () => {
          mockMediaUploadService.uploadRequestFiles.mockImplementationOnce(
            async (_req: any, resource: any) => uploadsFor(resource.resourceId)
          );
          (mockEventEmitter.emit as jest.Mock).mockClear();
          const ctx = createMockContext(testClient.cuid, adminUser._id.toString(), ROLES.ADMIN);

          const result = await propertyService.addProperty(
            ctx as any,
            newPropertyData() as any,
            scannedFiles
          );

          const { pid } = result.data;
          expect(mockMediaUploadService.uploadRequestFiles).toHaveBeenCalledWith(
            { scannedFiles },
            expect.objectContaining({ resourceName: 'property', resourceId: pid })
          );
          const saved = await Property.findOne({ pid }).lean();
          expect(saved!.images).toEqual([
            expect.objectContaining({ key: `property/${pid}/front.png`, filename: 'front.png' }),
          ]);
          expect(saved!.documents).toEqual([
            expect.objectContaining({
              key: `property/${pid}/deed.pdf`,
              documentType: 'deed',
              status: 'active',
            }),
          ]);
          expect(result.data.images[0]).toEqual(
            expect.objectContaining({ key: `property/${pid}/front.png`, url: expect.any(String) })
          );
          expect(mockEventEmitter.emit).toHaveBeenCalledWith(
            EventTypes.UPLOAD_COMPLETED,
            expect.objectContaining({ resourceName: 'property', resourceId: pid })
          );
        });

        it('removes the uploaded files when the property is not created', async () => {
          const uploads = uploadsFor('PENDING');
          mockMediaUploadService.uploadRequestFiles.mockResolvedValueOnce(uploads);
          mockMediaUploadService.removeUploadedFiles.mockClear();
          const createProperty = jest
            .spyOn(PropertyDAO.prototype, 'createProperty')
            .mockRejectedValueOnce(new Error('insert failed'));
          const ctx = createMockContext(testClient.cuid, adminUser._id.toString(), ROLES.ADMIN);

          try {
            await expect(
              propertyService.addProperty(ctx as any, newPropertyData() as any, scannedFiles)
            ).rejects.toThrow('insert failed');
          } finally {
            createProperty.mockRestore();
          }

          expect(mockMediaUploadService.removeUploadedFiles).toHaveBeenCalledWith(uploads);
        });
      });

      it("prices the property in the account's currency, not the one sent", async () => {
        await Client.updateOne({ cuid: testClient.cuid }, { 'settings.defaultCurrency': 'CAD' });
        const ctx = createMockContext(testClient.cuid, adminUser._id.toString(), ROLES.ADMIN);

        const result = await propertyService.addProperty(
          ctx as any,
          {
            name: `Toronto Property ${Date.now()}`,
            propertyType: 'apartment',
            maxAllowedUnits: 10,
            fullAddress: '88 Kensington Ave, Toronto, ON M5T 2K2',
            address: {
              street: 'Kensington Ave',
              city: 'Toronto',
              state: 'ON',
              postCode: 'M5T 2K2',
              country: 'Canada',
              fullAddress: '88 Kensington Ave, Toronto, ON M5T 2K2',
            },
            specifications: { totalArea: 5000 },
            fees: { rentAmount: '1850', currency: 'USD' },
            occupancyStatus: 'vacant',
            computedLocation: { type: 'Point', coordinates: [-79.4013, 43.6547] },
          } as any
        );

        const savedProperty = await Property.findOne({ pid: result.data.pid }).lean();
        expect(savedProperty?.fees?.currency).toBe('CAD');
      });

      it('should create property requiring approval for staff user', async () => {
        // Verify staff user has correct department
        const staffProfile = await Profile.findOne({ user: staffUser._id });
        expect(staffProfile).not.toBeNull();
        expect(staffProfile!.employeeInfo?.department).toBe('operations');

        const propertyData = {
          name: `Staff Property ${Date.now()}`,
          propertyType: 'house' as const,
          maxAllowedUnits: 1,
          fullAddress: '456 Oak Ave, Boston, MA 02101',
          address: {
            street: '456 Oak Ave',
            city: 'Boston',
            state: 'MA',
            postCode: '02101',
            country: 'USA',
            fullAddress: '456 Oak Ave, Boston, MA 02101',
          },
          description: {
            text: 'Test house property for staff user approval workflow',
          },
          specifications: {
            bedrooms: 3,
            bathrooms: 2,
            totalArea: 2000,
          },
          fees: {
            rentAmount: '950',
            currency: 'USD',
          },
          occupancyStatus: 'vacant' as const,
          computedLocation: {
            type: 'Point',
            coordinates: [-71.0589, 42.3601], // Boston coordinates
          },
        };

        const ctx = createMockContext(testClient.cuid, staffUser._id.toString(), ROLES.STAFF);

        const result = await propertyService.addProperty(ctx as any, propertyData as any);

        expect(result.success).toBe(true);
        expect(result.message).toContain('approval');

        // Assert: Property is pending approval
        const savedProperty = await Property.findOne({ pid: result.data.pid });
        expect(savedProperty!.approvalStatus).toBe(PropertyApprovalStatusEnum.PENDING);
        expect(savedProperty!.createdBy.toString()).toBe(staffUser._id.toString());

        // Assert: Notification service was called
        expect(mockNotificationService.handlePropertyUpdateNotifications).toHaveBeenCalled();
      });

      it('should reject duplicate property address', async () => {
        const propertyData = {
          name: 'Duplicate Property',
          propertyType: 'condominium' as const,
          maxAllowedUnits: 10,
          fullAddress: '789 Elm St, Chicago, IL 60601',
          address: {
            street: '789 Elm St',
            city: 'Chicago',
            state: 'IL',
            postCode: '60601',
            country: 'USA',
            fullAddress: '789 Elm St, Chicago, IL 60601',
          },
          description: {
            text: 'Test condominium property for duplicate address validation',
          },
          specifications: {
            totalArea: 1200,
          },
          fees: {
            rentAmount: '900',
            currency: 'USD',
          },
          occupancyStatus: 'vacant' as const,
          computedLocation: {
            type: 'Point',
            coordinates: [-87.6298, 41.8781], // Chicago coordinates
          },
        };

        const ctx = createMockContext(testClient.cuid, adminUser._id.toString(), ROLES.ADMIN);

        // Create first property
        await propertyService.addProperty(ctx as any, propertyData as any);

        // Try to create duplicate
        await expect(
          propertyService.addProperty(ctx as any, propertyData as any)
        ).rejects.toThrow();

        // Verify only one property exists
        const properties = await Property.find({
          cuid: testClient.cuid,
          'address.fullAddress': propertyData.address.fullAddress,
        });
        expect(properties).toHaveLength(1);
      });

      it('should validate occupied property has rental amount', async () => {
        const propertyData = {
          name: 'Invalid Occupied Property',
          propertyType: 'house' as const,
          maxAllowedUnits: 1,
          fullAddress: '999 Test Rd, Austin, TX 78701',
          address: {
            street: '999 Test Rd',
            city: 'Austin',
            state: 'TX',
            postCode: '78701',
            country: 'USA',
            fullAddress: '999 Test Rd, Austin, TX 78701',
          },
          description: {
            text: 'Test house property for rental amount validation',
          },
          specifications: {
            bedrooms: 4,
            bathrooms: 3,
            totalArea: 2500,
          },
          fees: {
            rentAmount: '0', // Invalid for occupied property
            currency: 'USD',
          },
          occupancyStatus: 'occupied' as const,
        };

        const ctx = createMockContext(testClient.cuid, adminUser._id.toString(), ROLES.ADMIN);

        await expect(propertyService.addProperty(ctx as any, propertyData as any)).rejects.toThrow(
          ValidationRequestError
        );

        // Verify no property was created
        const properties = await Property.find({ cuid: testClient.cuid });
        expect(properties).toHaveLength(0);
      });

      describe('assignedStaff and pending uploads', () => {
        const buildHouse = (overrides: Record<string, unknown> = {}) => ({
          name: `Staffed House ${Date.now()}`,
          propertyType: 'house' as const,
          maxAllowedUnits: 1,
          address: {
            street: '12 Elm St',
            city: 'Austin',
            state: 'TX',
            postCode: '78701',
            country: 'USA',
            unitNumber: '4B',
            fullAddress: '12 Elm St, Austin, TX 78701',
          },
          description: { text: 'House with staff assigned at creation' },
          specifications: { bedrooms: 3, bathrooms: 2, totalArea: 1800 },
          fees: { rentAmount: '950', currency: 'USD' },
          occupancyStatus: 'vacant' as const,
          computedLocation: { type: 'Point', coordinates: [-97.7431, 30.2672] },
          ...overrides,
        });

        it('resolves manager and staff uids to ObjectIds, deduped and without the manager', async () => {
          const ctx = createMockContext(testClient.cuid, adminUser._id.toString(), ROLES.ADMIN);
          const staffId = staffUser._id.toString();

          const result = await propertyService.addProperty(
            ctx as any,
            buildHouse({
              managedBy: adminUser.uid,
              assignedStaff: [staffUser.uid, staffUser.uid, adminUser.uid],
            }) as any
          );

          const saved = await Property.findOne({ pid: result.data.pid })
            .select('+verificationDetails')
            .lean();
          expect(saved!.managedBy!.toString()).toBe(adminUser._id.toString());
          expect(saved!.assignedStaff).toHaveLength(1);
          expect(saved!.assignedStaff![0]).toBeInstanceOf(Types.ObjectId);
          expect(saved!.assignedStaff![0].toString()).toBe(staffId);
          expect(saved!.address.unitNumber).toBe('4B');
        });

        it('accepts rent and management fees above $1000/$500 and stores them in cents', async () => {
          const ctx = createMockContext(testClient.cuid, adminUser._id.toString(), ROLES.ADMIN);

          const result = await propertyService.addProperty(
            ctx as any,
            buildHouse({
              fees: { rentAmount: '1200', managementFees: '750', currency: 'USD' },
            }) as any
          );

          const saved = await Property.findOne({ pid: result.data.pid })
            .select('+verificationDetails')
            .lean();
          expect(saved!.fees.rentAmount).toBe(120000);
          expect(saved!.fees.managementFees).toBe(75000);
        });

        it('rejects a manager uid from another client', async () => {
          const otherClient = await createTestClient();
          const outsider = await createTestUser(otherClient.cuid, {
            roles: [ROLES.MANAGER],
            email: `outside-manager-${Date.now()}@test.com`,
          });
          const ctx = createMockContext(testClient.cuid, adminUser._id.toString(), ROLES.ADMIN);

          await expect(
            propertyService.addProperty(ctx as any, buildHouse({ managedBy: outsider.uid }) as any)
          ).rejects.toThrow(BadRequestError);
          expect(await Property.countDocuments({ cuid: testClient.cuid })).toBe(0);
        });

        it('rejects staff who are not connected to the client', async () => {
          const otherClient = await createTestClient();
          const outsider = await createTestUser(otherClient.cuid, {
            roles: [ROLES.STAFF],
            email: `outsider-${Date.now()}@test.com`,
          });
          const ctx = createMockContext(testClient.cuid, adminUser._id.toString(), ROLES.ADMIN);

          await expect(
            propertyService.addProperty(
              ctx as any,
              buildHouse({ assignedStaff: [outsider.uid] }) as any
            )
          ).rejects.toThrow(BadRequestError);
          expect(await Property.countDocuments({ cuid: testClient.cuid })).toBe(0);
        });

        it('does not persist media entries that only describe a file being uploaded', async () => {
          const ctx = createMockContext(testClient.cuid, adminUser._id.toString(), ROLES.ADMIN);

          const result = await propertyService.addProperty(
            ctx as any,
            buildHouse({
              documents: [{ documentType: 'deed', status: 'active', uploadedAt: new Date() }],
              images: [{ status: 'active', uploadedAt: new Date() }],
            }) as any
          );

          const saved = await Property.findOne({ pid: result.data.pid })
            .select('+verificationDetails')
            .lean();
          expect(saved!.documents).toHaveLength(0);
          expect(saved!.images).toHaveLength(0);
        });
      });
    }); // End addProperty

    describe('updateClientProperty', () => {
      it('should update property directly for admin user', async () => {
        // Create property first
        const property = await createTestProperty(testClient.cuid, testClient._id, {
          name: 'Original Name',
          operationalStatus: 'available',
        });

        const updateData = {
          name: 'Updated Name',
          description: {
            text: 'Updated description',
            html: '<p>Updated description</p>',
          },
        };

        const result = await propertyService.updateClientProperty(
          {
            cuid: testClient.cuid,
            pid: property.pid,
            currentuser: {
              sub: adminUser._id.toString(),
              displayName: adminUser.firstName,
              fullname: `${adminUser.firstName} ${adminUser.lastName}`,
              client: { cuid: testClient.cuid, role: ROLES.ADMIN },
            },
          } as any,
          updateData
        );

        expect(result.success).toBe(true);
        expect(result.data.name).toBe('Updated Name');

        // Verify database update
        const updatedProperty = await Property.findById(property._id);
        expect(updatedProperty!.name).toBe('Updated Name');
        expect(updatedProperty!.approvalStatus).toBe('approved');
        expect(updatedProperty!.pendingChanges).toBeNull();
      });

      it('records ownership history only when the owner changes, continuing from the last entry', async () => {
        const property = await createTestProperty(testClient.cuid, testClient._id);
        const previousEnd = new Date('2025-06-30T00:00:00Z');
        await Property.findByIdAndUpdate(property._id, {
          owner: { type: 'external_owner', name: 'Jo Owner' },
          ownershipHistory: [
            {
              owner: { type: 'external_owner', name: 'First Owner' },
              effectiveFrom: new Date('2025-01-01T00:00:00Z'),
              effectiveTo: previousEnd,
            },
          ],
        });
        const adminCtx = {
          cuid: testClient.cuid,
          pid: property.pid,
          currentuser: {
            sub: adminUser._id.toString(),
            displayName: adminUser.firstName,
            fullname: `${adminUser.firstName} ${adminUser.lastName}`,
            client: { cuid: testClient.cuid, role: ROLES.ADMIN },
          },
        } as any;
        const loadHistory = async () =>
          (await Property.findById(property._id).select('+ownershipHistory').lean())!
            .ownershipHistory!;

        await propertyService.updateClientProperty(adminCtx, {
          owner: { type: 'external_owner', name: 'Jo Owner' },
        } as any);
        expect(await loadHistory()).toHaveLength(1);

        await propertyService.updateClientProperty(adminCtx, {
          owner: { type: 'external_owner', name: 'New Owner' },
        } as any);
        const history = await loadHistory();
        expect(history).toHaveLength(2);
        expect(history[1].owner.name).toBe('Jo Owner');
        expect(history[1].effectiveFrom).toEqual(previousEnd);
      });

      it('should create pending changes for staff user', async () => {
        const property = await createTestProperty(testClient.cuid, testClient._id, {
          name: 'Staff Update Test',
          operationalStatus: 'available',
        });

        // Ensure property is approved first
        await Property.findByIdAndUpdate(property._id, {
          approvalStatus: PropertyApprovalStatusEnum.APPROVED,
        });

        const updateData = {
          name: 'Staff Updated Name',
        };

        const result = await propertyService.updateClientProperty(
          {
            cuid: testClient.cuid,
            pid: property.pid,
            currentuser: {
              sub: staffUser._id.toString(),
              displayName: staffUser.firstName,
              fullname: `${staffUser.firstName} ${staffUser.lastName}`,
              client: { cuid: testClient.cuid, role: ROLES.STAFF },
            },
          } as any,
          updateData
        );

        expect(result.success).toBe(true);
        expect(result.message).toContain('approval');
        expect(result.data.heldForApproval).toEqual(['name']);

        // Verify pending changes exist
        const updatedProperty = await Property.findById(property._id);
        expect(updatedProperty!.name).toBe('Staff Update Test'); // Original name unchanged
        expect(updatedProperty!.pendingChanges).toBeDefined();
        expect((updatedProperty!.pendingChanges as any).name).toBe('Staff Updated Name');
        // A live property stays approved, so leasing isn't blocked while the edit waits
        expect(updatedProperty!.approvalStatus).toBe(PropertyApprovalStatusEnum.APPROVED);
      });

      it('lets an admin override pending staff changes and records an overridden entry', async () => {
        const property = await createTestProperty(testClient.cuid, testClient._id, {
          name: 'Override Target',
          operationalStatus: 'available',
        });
        await Property.findByIdAndUpdate(property._id, {
          approvalStatus: PropertyApprovalStatusEnum.PENDING,
          pendingChanges: {
            name: 'Staff Proposed Name',
            updatedBy: staffUser._id,
            updatedAt: new Date(),
            displayName: 'Staff Member',
          },
        });

        const result = await propertyService.updateClientProperty(
          {
            cuid: testClient.cuid,
            pid: property.pid,
            currentuser: {
              sub: adminUser._id.toString(),
              displayName: adminUser.firstName,
              fullname: `${adminUser.firstName} ${adminUser.lastName}`,
              client: { cuid: testClient.cuid, role: ROLES.ADMIN },
            },
          } as any,
          { name: 'Admin Name' }
        );

        expect(result.success).toBe(true);
        const updated = await Property.findById(property._id).lean();
        expect(updated!.name).toBe('Admin Name');
        expect(updated!.pendingChanges).toBeNull();
        expect(updated!.approvalDetails?.at(-1)).toMatchObject({ action: 'overridden' });
      });

      describe('image removal', () => {
        const seedImages = (uploadedBy: any) => [
          {
            url: 'https://cdn.example.com/property/a.png',
            key: 'property/a.png',
            filename: 'a.png',
            uploadedBy,
          },
          {
            url: 'https://cdn.example.com/property/b.png',
            key: 'property/b.png',
            filename: 'b.png',
            uploadedBy,
          },
        ];

        const asUser = (user: any, role: string) =>
          ({
            sub: user._id.toString(),
            displayName: user.firstName,
            fullname: `${user.firstName} ${user.lastName}`,
            client: { cuid: testClient.cuid, role },
          }) as any;

        const createPropertyWithImages = async () => {
          const property = await createTestProperty(testClient.cuid, testClient._id, {
            name: 'Property With Images',
            operationalStatus: 'available',
          });
          await Property.findByIdAndUpdate(property._id, {
            images: seedImages(adminUser._id),
            approvalStatus: PropertyApprovalStatusEnum.APPROVED,
          });
          return (await Property.findById(property._id).lean())!;
        };

        beforeEach(() => {
          mockMediaUploadService.handleMediaDeletion.mockClear();
        });

        it('clears every image when an admin removes all of them (empty array)', async () => {
          const property = await createPropertyWithImages();

          const result = await propertyService.updateClientProperty(
            {
              cuid: testClient.cuid,
              pid: property.pid,
              currentuser: asUser(adminUser, ROLES.ADMIN),
            },
            { images: [] } as any
          );

          expect(result.success).toBe(true);
          const updated = await Property.findById(property._id).lean();
          expect(updated!.images).toHaveLength(0);
          expect(mockMediaUploadService.handleMediaDeletion).toHaveBeenCalledWith(
            expect.arrayContaining([
              expect.objectContaining({ key: 'property/a.png' }),
              expect.objectContaining({ key: 'property/b.png' }),
            ]),
            [],
            adminUser._id.toString(),
            false
          );
        });

        it('keeps the remaining images when an admin removes one', async () => {
          const property = await createPropertyWithImages();
          const remaining = [property.images![1]];

          await propertyService.updateClientProperty(
            {
              cuid: testClient.cuid,
              pid: property.pid,
              currentuser: asUser(adminUser, ROLES.ADMIN),
            },
            { images: remaining } as any
          );

          const updated = await Property.findById(property._id).lean();
          expect(updated!.images!.map((img: any) => img.key)).toEqual(['property/b.png']);
          expect(mockMediaUploadService.handleMediaDeletion).toHaveBeenCalledTimes(1);
        });

        it('leaves images untouched when the update does not include them', async () => {
          const property = await createPropertyWithImages();

          await propertyService.updateClientProperty(
            {
              cuid: testClient.cuid,
              pid: property.pid,
              currentuser: asUser(adminUser, ROLES.ADMIN),
            },
            { name: 'Renamed Only' } as any
          );

          const updated = await Property.findById(property._id).lean();
          expect(updated!.images).toHaveLength(2);
          expect(mockMediaUploadService.handleMediaDeletion).not.toHaveBeenCalled();
        });

        it('applies a staff removal straight away — images need no approval', async () => {
          const property = await createPropertyWithImages();

          await propertyService.updateClientProperty(
            {
              cuid: testClient.cuid,
              pid: property.pid,
              currentuser: asUser(staffUser, ROLES.STAFF),
            },
            { images: [] } as any
          );

          const updated = await Property.findById(property._id).lean();
          expect(updated!.images).toHaveLength(0);
          expect(updated!.pendingChanges).toBeNull();
          expect(mockMediaUploadService.handleMediaDeletion).toHaveBeenCalled();
        });
      });

      it('should throw error when property not found', async () => {
        const updateData = { name: 'Non-existent Property' };

        await expect(
          propertyService.updateClientProperty(
            {
              cuid: testClient.cuid,
              pid: 'non-existent-pid',
              currentuser: {
                sub: adminUser._id.toString(),
                displayName: adminUser.firstName,
                client: { cuid: testClient.cuid, role: ROLES.ADMIN },
              },
            } as any,
            updateData
          )
        ).rejects.toThrow(NotFoundError);
      });
    }); // End updateClientProperty

    describe('address changes and staff approvals', () => {
      const userFor = (user: any, role: string) =>
        ({
          sub: user._id.toString(),
          displayName: user.firstName,
          fullname: `${user.firstName} ${user.lastName}`,
          client: { cuid: testClient.cuid, role },
        }) as any;

      const edit = (pid: string, user: any, role: string, updateData: Record<string, unknown>) =>
        propertyService.updateClientProperty(
          { cuid: testClient.cuid, pid, currentuser: userFor(user, role) },
          updateData as any
        );

      const newAddress = {
        fullAddress: '40 Oak Ave, Toronto, ON M5V 2T6, Canada',
        streetNumber: '40',
        street: 'Oak Ave',
      };

      const geocodeOnce = () =>
        mockGeoCoderService.parseLocation.mockResolvedValueOnce({
          success: true,
          data: {
            street: 'Oak Ave',
            streetNumber: '40',
            city: 'Toronto',
            state: 'Ontario',
            postCode: 'M5V 2T6',
            country: 'Canada',
            fullAddress: newAddress.fullAddress,
            coordinates: [-79.39, 43.64],
          },
        });

      const externallyOwned = async () => {
        const property = await createTestProperty(testClient.cuid, testClient._id);
        await Property.findByIdAndUpdate(property._id, {
          owner: { type: 'external_owner', name: 'Jo Owner' },
          verificationGracePeriod: {
            expiresAt: new Date(Date.now() + 86400000),
            grantedBy: adminUser._id,
          },
        });
        return property;
      };

      it('a manager move replaces the address, geocodes it and resets verification', async () => {
        const property = await externallyOwned();
        geocodeOnce();

        await edit(property.pid, adminUser, ROLES.ADMIN, { address: newAddress });

        const saved = await Property.findById(property._id)
          .select('+verificationGracePeriod +verificationDetails')
          .lean();
        expect(saved!.address).toEqual({
          ...newAddress,
          city: 'Toronto',
          state: 'Ontario',
          postCode: 'M5V 2T6',
          country: 'Canada',
        });
        expect(saved!.computedLocation!.coordinates).toEqual([-79.39, 43.64]);
        expect(saved!.verificationStatus).toBe('unverified');
        expect(saved!.verificationGracePeriod).toBeUndefined();
        expect(saved!.verificationDetails!.at(-1)).toMatchObject({ action: 'reset' });
      });

      it('saves a move without a location when the geocoder is down', async () => {
        const property = await externallyOwned();

        await edit(property.pid, adminUser, ROLES.ADMIN, { address: newAddress });

        const saved = await Property.findById(property._id).lean();
        expect(saved!.address.fullAddress).toBe(newAddress.fullAddress);
        expect(saved!.address.city).toBeUndefined(); // the old city doesn't survive the move
        expect(saved!.computedLocation).toBeUndefined();
      });

      it('rejects a move onto another property address', async () => {
        const other = await createTestProperty(testClient.cuid, testClient._id);
        const property = await createTestProperty(testClient.cuid, testClient._id);

        await expect(
          edit(property.pid, adminUser, ROLES.ADMIN, {
            address: { fullAddress: other.address.fullAddress!.toUpperCase(), streetNumber: '1' },
          })
        ).rejects.toThrow('A property with this address already exists for this client');
      });

      it('holds a staff move for approval, then applies it in full', async () => {
        const property = await externallyOwned();
        const originalAddress = property.address.fullAddress;

        const result = await edit(property.pid, staffUser, ROLES.STAFF, { address: newAddress });

        expect(result.data.heldForApproval).toEqual(['address']);
        let saved = await Property.findById(property._id).lean();
        expect(saved!.address.fullAddress).toBe(originalAddress);
        expect(saved!.approvalStatus).toBe('approved');
        expect(saved!.verificationStatus).toBe('verified');

        geocodeOnce();
        await propertyService.approveProperty(
          testClient.cuid,
          property.pid,
          userFor(adminUser, ROLES.ADMIN)
        );

        saved = await Property.findById(property._id).lean();
        expect(saved!.address).toMatchObject({ ...newAddress, city: 'Toronto' });
        expect(saved!.computedLocation!.coordinates).toEqual([-79.39, 43.64]);
        expect(saved!.verificationStatus).toBe('unverified');
        expect(saved!.pendingChanges).toBeNull();
        expect(saved).not.toHaveProperty('displayName');
      });

      it('rejects a staff move onto another property address before it reaches a manager', async () => {
        const other = await createTestProperty(testClient.cuid, testClient._id);
        const property = await createTestProperty(testClient.cuid, testClient._id);

        await expect(
          edit(property.pid, staffUser, ROLES.STAFF, {
            address: { fullAddress: other.address.fullAddress, streetNumber: '1' },
          })
        ).rejects.toThrow('A property with this address already exists for this client');
      });

      it('saves operational staff fields now and holds the rest', async () => {
        const property = await createTestProperty(testClient.cuid, testClient._id, {
          name: 'Before',
        });

        const result = await edit(property.pid, staffUser, ROLES.STAFF, {
          name: 'After',
          description: { text: 'Freshly painted' },
          utilities: { water: true },
        });

        expect(result.data.heldForApproval).toEqual(['name']);
        expect(result.message).toBe(
          'Property updated. Some changes are waiting for manager approval.'
        );
        const saved = await Property.findById(property._id).lean();
        expect(saved!.description?.text).toBe('Freshly painted');
        expect(saved!.utilities!.water).toBe(true);
        expect(saved!.name).toBe('Before');
        expect((saved!.pendingChanges as any).name).toBe('After');
      });

      it('saves an operational-only staff edit with nothing pending', async () => {
        const property = await createTestProperty(testClient.cuid, testClient._id);

        const result = await edit(property.pid, staffUser, ROLES.STAFF, {
          description: { text: 'New text' },
        });

        expect(result.data.heldForApproval).toEqual([]);
        expect(mockNotificationService.handlePropertyUpdateNotifications).not.toHaveBeenCalled();
        const saved = await Property.findById(property._id).lean();
        expect(saved!.pendingChanges).toBeNull();
      });

      it("lets staff save operational fields while someone else's changes wait", async () => {
        const property = await createTestProperty(testClient.cuid, testClient._id);
        await Property.findByIdAndUpdate(property._id, {
          pendingChanges: {
            name: 'Other Staff Name',
            updatedBy: adminUser._id,
            updatedAt: new Date(),
            displayName: 'Someone Else',
          },
        });

        await edit(property.pid, staffUser, ROLES.STAFF, { description: { text: 'Allowed' } });
        await expect(
          edit(property.pid, staffUser, ROLES.STAFF, { name: 'Blocked' })
        ).rejects.toThrow(BadRequestError);

        const saved = await Property.findById(property._id).lean();
        expect(saved!.description?.text).toBe('Allowed');
        expect((saved!.pendingChanges as any).name).toBe('Other Staff Name');
      });

      it('adds a second staff submission to the first instead of replacing it', async () => {
        const property = await createTestProperty(testClient.cuid, testClient._id);

        await edit(property.pid, staffUser, ROLES.STAFF, { name: 'First' });
        await edit(property.pid, staffUser, ROLES.STAFF, { operationalStatus: 'maintenance' });

        const saved = await Property.findById(property._id).lean();
        expect(saved!.pendingChanges).toMatchObject({
          name: 'First',
          operationalStatus: 'maintenance',
        });
      });

      it("keeps the rent when a fees edit doesn't send it", async () => {
        const property = await createTestProperty(testClient.cuid, testClient._id);
        await Property.findByIdAndUpdate(property._id, {
          fees: { currency: 'USD', rentAmount: 150000, managementFees: 0, securityDeposit: 0 },
        });

        await edit(property.pid, adminUser, ROLES.ADMIN, { fees: { managementFees: 25 } });

        const saved = await Property.findById(property._id).lean();
        expect(saved!.fees.rentAmount).toBe(150000);
        expect(saved!.fees.managementFees).toBe(2500);
      });

      describe('rejecting waiting changes', () => {
        const stageStaffChanges = (approvalStatus: string, approvalDetails: any[] = []) =>
          createTestProperty(testClient.cuid, testClient._id, { name: 'Original' }).then(
            async (property) => {
              await Property.findByIdAndUpdate(property._id, {
                approvalStatus,
                approvalDetails,
                pendingChanges: {
                  name: 'Staff Name',
                  updatedBy: staffUser._id,
                  updatedAt: new Date(),
                  displayName: 'Staff Member',
                },
              });
              return property;
            }
          );

        const reject = (pid: string) =>
          propertyService.rejectProperty(
            testClient.cuid,
            pid,
            userFor(adminUser, ROLES.ADMIN),
            'Not right'
          );

        it('rejects a property that was never approved instead of approving it', async () => {
          const property = await stageStaffChanges('pending', [
            { action: 'created', actor: staffUser._id, timestamp: new Date() },
          ]);

          const result = await reject(property.pid);

          const saved = await Property.findById(property._id).lean();
          expect(saved!.approvalStatus).toBe('rejected');
          expect(saved!.pendingChanges).toBeNull();
          expect(saved!.name).toBe('Original');
          expect(result.message).toBe('Property rejected');
        });

        it('keeps a live property approved when only its changes are rejected', async () => {
          const property = await stageStaffChanges('approved');

          await reject(property.pid);

          const saved = await Property.findById(property._id).lean();
          expect(saved!.approvalStatus).toBe('approved');
          expect(saved!.name).toBe('Original');
        });

        it('restores a live property an older staff edit switched to pending', async () => {
          const property = await stageStaffChanges('pending', [
            { action: 'approved', actor: adminUser._id, timestamp: new Date() },
          ]);

          await reject(property.pid);

          const saved = await Property.findById(property._id).lean();
          expect(saved!.approvalStatus).toBe('approved');
        });
      });

      it('returns the duplicate address against the address field', async () => {
        const other = await createTestProperty(testClient.cuid, testClient._id);
        const property = await createTestProperty(testClient.cuid, testClient._id);

        await expect(
          edit(property.pid, adminUser, ROLES.ADMIN, {
            address: { fullAddress: other.address.fullAddress, streetNumber: '1' },
          })
        ).rejects.toMatchObject({
          errorInfo: { 'address.fullAddress': [expect.stringContaining('already exists')] },
        });
      });

      it('lists an approved property with waiting staff changes for approval', async () => {
        const property = await createTestProperty(testClient.cuid, testClient._id);
        await edit(property.pid, staffUser, ROLES.STAFF, { name: 'Needs review' });

        const result = await propertyService.getPendingApprovals(
          testClient.cuid,
          userFor(adminUser, ROLES.ADMIN),
          { page: 1, limit: 10 } as any
        );

        expect(result.data.items.map((item: any) => item.pid)).toContain(property.pid);
      });
    });

    describe('approveProperty', () => {
      it('should approve property and apply pending changes', async () => {
        // Create property with pending changes
        const property = await createTestProperty(testClient.cuid, testClient._id, {
          name: 'Pending Property',
        });

        await Property.findByIdAndUpdate(property._id, {
          approvalStatus: PropertyApprovalStatusEnum.PENDING,
          pendingChanges: {
            name: 'Approved Name',
            updatedBy: staffUser._id,
            updatedAt: new Date(),
            displayName: `${staffUser.firstName} ${staffUser.lastName}`,
          },
        });

        const result = await propertyService.approveProperty(
          testClient.cuid,
          property.pid,
          {
            sub: adminUser._id.toString(),
            displayName: adminUser.firstName,
            client: { cuid: testClient.cuid, role: ROLES.ADMIN },
          } as any,
          'Looks good'
        );

        expect(result.success).toBe(true);
        expect(result.data.name).toBe('Approved Name');

        // Verify database state
        const approvedProperty = await Property.findById(property._id);
        expect(approvedProperty!.approvalStatus).toBe('approved');
        expect(approvedProperty!.pendingChanges).toBeNull();
        expect(approvedProperty!.name).toBe('Approved Name');
      });

      it('should handle approval for new property creation', async () => {
        const property = await createTestProperty(testClient.cuid, testClient._id, {
          name: 'New Property Pending',
        });

        await Property.findByIdAndUpdate(property._id, {
          approvalStatus: PropertyApprovalStatusEnum.PENDING,
          approvalDetails: [
            {
              action: 'created',
              actor: staffUser._id,
              timestamp: new Date(),
            },
          ],
        });

        const result = await propertyService.approveProperty(testClient.cuid, property.pid, {
          sub: adminUser._id.toString(),
          displayName: adminUser.firstName,
          client: { cuid: testClient.cuid, role: ROLES.ADMIN },
        } as any);

        expect(result.success).toBe(true);

        const approvedProperty = await Property.findById(property._id);
        expect(approvedProperty!.approvalStatus).toBe('approved');
      });
    }); // End approveProperty

    describe('rejectProperty', () => {
      it('should reject property and clear pending changes', async () => {
        const property = await createTestProperty(testClient.cuid, testClient._id, {
          name: 'Property to Reject',
        });

        // First approve the property, then set it to pending with changes
        await Property.findByIdAndUpdate(property._id, {
          approvalStatus: PropertyApprovalStatusEnum.APPROVED,
        });

        await Property.findByIdAndUpdate(property._id, {
          approvalStatus: PropertyApprovalStatusEnum.PENDING,
          // Live before the staff edit, which (in older data) switched it to pending
          approvalDetails: [{ action: 'approved', actor: adminUser._id, timestamp: new Date() }],
          pendingChanges: {
            name: 'Rejected Name',
            updatedBy: staffUser._id,
            updatedAt: new Date(),
          },
        });

        const result = await propertyService.rejectProperty(
          testClient.cuid,
          property.pid,
          {
            sub: adminUser._id.toString(),
            displayName: adminUser.firstName,
            client: { cuid: testClient.cuid, role: ROLES.ADMIN },
          } as any,
          'Does not meet standards'
        );

        expect(result.success).toBe(true);
        expect(result.message).toContain('preserved');

        // Verify database state - original data preserved
        const rejectedProperty = await Property.findById(property._id);
        expect(rejectedProperty!.name).toBe('Property to Reject'); // Original name
        expect(rejectedProperty!.pendingChanges).toBeNull();
        // The live data is still the approved version, so it leaves the pending list
        expect(rejectedProperty!.approvalStatus).toBe('approved');
        expect(rejectedProperty!.approvalDetails?.at(-1)).toMatchObject({
          action: 'rejected',
          rejectionReason: 'Does not meet standards',
        });
      });

      it('should reject new property creation', async () => {
        const property = await createTestProperty(testClient.cuid, testClient._id, {
          name: 'New Property to Reject',
        });

        await Property.findByIdAndUpdate(property._id, {
          approvalStatus: PropertyApprovalStatusEnum.PENDING,
        });

        const result = await propertyService.rejectProperty(
          testClient.cuid,
          property.pid,
          {
            sub: adminUser._id.toString(),
            displayName: adminUser.firstName,
            client: { cuid: testClient.cuid, role: ROLES.ADMIN },
          } as any,
          'Not a valid property'
        );

        expect(result.success).toBe(true);

        const rejectedProperty = await Property.findById(property._id);
        expect(rejectedProperty!.approvalStatus).toBe('rejected');
      });

      it('should require rejection reason', async () => {
        const property = await createTestProperty(testClient.cuid, testClient._id);

        await expect(
          propertyService.rejectProperty(
            testClient.cuid,
            property.pid,
            {
              sub: adminUser._id.toString(),
              client: { cuid: testClient.cuid, role: ROLES.ADMIN },
            } as any,
            '' // Empty reason
          )
        ).rejects.toThrow(BadRequestError);
      });
    }); // End rejectProperty

    describe('bulk approval decisions', () => {
      const adminCaller = () =>
        ({
          sub: adminUser._id.toString(),
          displayName: adminUser.firstName,
          client: { cuid: testClient.cuid, role: ROLES.ADMIN },
        }) as any;

      const seedPendingEdit = async (name: string, proposedName: string) => {
        const property = await createTestProperty(testClient.cuid, testClient._id, { name });
        await Property.findByIdAndUpdate(property._id, {
          approvalStatus: PropertyApprovalStatusEnum.PENDING,
          // Live before the staff edit, which (in older data) switched it to pending
          approvalDetails: [{ action: 'approved', actor: adminUser._id, timestamp: new Date() }],
          pendingChanges: {
            name: proposedName,
            updatedBy: staffUser._id,
            updatedAt: new Date(),
            displayName: 'Staff Member',
          },
        });
        return property;
      };

      it('bulk approve applies each pending change and records the approver', async () => {
        const first = await seedPendingEdit('First', 'First Approved');
        const second = await seedPendingEdit('Second', 'Second Approved');

        const result = await propertyService.bulkApproveProperties(
          testClient.cuid,
          [first.pid, second.pid],
          adminCaller()
        );

        expect(result.data).toMatchObject({ approved: 2, total: 2, failed: [] });
        for (const [property, name] of [
          [first, 'First Approved'],
          [second, 'Second Approved'],
        ] as const) {
          const saved = await Property.findById(property._id).lean();
          expect(saved!.name).toBe(name);
          expect(saved!.pendingChanges).toBeNull();
          expect(saved!.approvalStatus).toBe('approved');
          expect(saved!.approvalDetails?.at(-1)).toMatchObject({ action: 'approved' });
          expect(saved!.approvalDetails?.at(-1)?.actor.toString()).toBe(adminUser._id.toString());
        }
      });

      it('bulk approve reports properties that could not be approved', async () => {
        const pending = await seedPendingEdit('Pending', 'Pending Approved');

        const result = await propertyService.bulkApproveProperties(
          testClient.cuid,
          [pending.pid, 'missing-pid'],
          adminCaller()
        );

        expect(result.data.approved).toBe(1);
        expect(result.data.total).toBe(2);
        expect(result.data.failed).toEqual([
          expect.objectContaining({ pid: 'missing-pid', error: expect.any(String) }),
        ]);
      });

      it('bulk reject discards pending changes and records the reason', async () => {
        const edited = await seedPendingEdit('Edited', 'Edited Rejected');
        const newProperty = await createTestProperty(testClient.cuid, testClient._id, {
          name: 'Brand New',
        });
        await Property.findByIdAndUpdate(newProperty._id, {
          approvalStatus: PropertyApprovalStatusEnum.PENDING,
        });

        const result = await propertyService.bulkRejectProperties(
          testClient.cuid,
          [edited.pid, newProperty.pid],
          adminCaller(),
          'Incomplete details'
        );

        expect(result.data).toMatchObject({ rejected: 2, total: 2, failed: [] });

        const savedEdit = await Property.findById(edited._id).lean();
        expect(savedEdit!.name).toBe('Edited');
        expect(savedEdit!.pendingChanges).toBeNull();
        expect(savedEdit!.approvalStatus).toBe('approved');
        expect(savedEdit!.approvalDetails?.at(-1)).toMatchObject({
          action: 'rejected',
          rejectionReason: 'Incomplete details',
        });

        const savedNew = await Property.findById(newProperty._id).lean();
        expect(savedNew!.approvalStatus).toBe('rejected');
      });

      it('bulk reject leaves live approved properties without pending changes alone', async () => {
        const live = await createTestProperty(testClient.cuid, testClient._id, { name: 'Live' });
        await Property.findByIdAndUpdate(live._id, {
          approvalStatus: PropertyApprovalStatusEnum.APPROVED,
        });

        const result = await propertyService.bulkRejectProperties(
          testClient.cuid,
          [live.pid],
          adminCaller(),
          'Not needed'
        );

        expect(result.data.rejected).toBe(0);
        expect(result.data.failed).toHaveLength(1);
        const saved = await Property.findById(live._id).lean();
        expect(saved!.approvalStatus).toBe('approved');
      });
    });

    describe('unarchiveClientProperty', () => {
      const archiveOne = async (name: string) => {
        const property = await createTestProperty(testClient.cuid, testClient._id, { name });
        await Property.findByIdAndUpdate(property._id, { deletedAt: new Date() });
        return property;
      };

      it('restores an archived property on an unlimited (enterprise) plan', async () => {
        const archived = await archiveOne('Archived Enterprise');
        await createTestProperty(testClient.cuid, testClient._id, { name: 'Active One' });
        (propertyService as any).subscriptionDAO.findFirst.mockResolvedValueOnce({
          planName: 'enterprise',
          resourceTracker: { propertyCount: 2, unitCount: 0, seatCount: 0 },
        });

        const result = await propertyService.unarchiveClientProperty(testClient.cuid, archived.pid);

        expect(result.success).toBe(true);
        const restored = await Property.findById(archived._id).lean();
        expect(restored!.deletedAt).toBeNull();
      });

      it('blocks unarchiving when the active count has reached a finite plan limit', async () => {
        const archived = await archiveOne('Archived Essential');
        for (let i = 0; i < 3; i++) {
          await createTestProperty(testClient.cuid, testClient._id, { name: `Active ${i}` });
        }
        (propertyService as any).subscriptionDAO.findFirst.mockResolvedValueOnce({
          planName: 'essential',
          resourceTracker: { propertyCount: 4, unitCount: 0, seatCount: 0 },
        });

        await expect(
          propertyService.unarchiveClientProperty(testClient.cuid, archived.pid)
        ).rejects.toThrow(BadRequestError);
      });
    });

    describe('batchArchiveProperties', () => {
      it('archives every property and retires their notifications', async () => {
        const first = await createTestProperty(testClient.cuid, testClient._id, {
          name: 'Batch Archive One',
        });
        const second = await createTestProperty(testClient.cuid, testClient._id, {
          name: 'Batch Archive Two',
        });

        const result = await propertyService.batchArchiveProperties(
          testClient.cuid,
          [first.pid, second.pid],
          {
            sub: adminUser._id.toString(),
            client: { cuid: testClient.cuid, role: ROLES.ADMIN },
          } as any
        );

        expect(result.data).toEqual({ archived: 2 });
        expect(mockNotificationService.archiveNotificationsForProperties).toHaveBeenCalledWith(
          testClient.cuid,
          expect.arrayContaining([first.pid, second.pid])
        );
      });
    });

    describe('archiveClientProperty', () => {
      it('should archive property without active leases', async () => {
        const property = await createTestProperty(testClient.cuid, testClient._id, {
          name: 'Property to Archive',
        });

        const result = await propertyService.archiveClientProperty(testClient.cuid, property.pid, {
          sub: adminUser._id.toString(),
          client: { cuid: testClient.cuid, role: ROLES.ADMIN },
        } as any);

        expect(result.success).toBe(true);

        // Verify property is archived (soft delete via deletedAt)
        const archivedProperty = await Property.findById(property._id);
        expect(archivedProperty!.deletedAt).toBeDefined();
        expect(archivedProperty!.deletedAt).not.toBeNull();
        // Its notifications are retired so their links don't lead to "property not found"
        expect(mockNotificationService.archiveNotificationsForProperties).toHaveBeenCalledWith(
          testClient.cuid,
          [property.pid]
        );
      });

      it('should prevent archiving property with active leases', async () => {
        const property = await createTestProperty(testClient.cuid, testClient._id, {
          name: 'Property with Lease',
        });

        // Create active lease with all required fields for activation
        const startDate = new Date();
        const endDate = new Date();
        endDate.setMonth(endDate.getMonth() + 12); // 12 months later

        await Lease.create({
          luid: `lease-${Date.now()}`,
          cuid: testClient.cuid,
          tenantId: adminUser._id,
          property: {
            id: property._id,
            address: property.address.fullAddress,
          },
          status: 'active',
          approvalStatus: 'approved',
          duration: {
            startDate,
            endDate,
          },
          fees: {
            rentAmount: 1000,
            securityDeposit: 1000,
            rentDueDay: 1,
            currency: 'USD',
            acceptedPaymentMethod: 'e-transfer',
          },
          signedDate: new Date(),
          signingMethod: 'manual',
          signatures: [
            {
              userId: adminUser._id,
              role: 'tenant',
              signedAt: new Date(),
              signatureMethod: 'manual',
            },
          ],
          leaseDocuments: [
            {
              url: 'https://test.com/lease.pdf',
              key: 's3-key-test',
              filename: 'lease.pdf',
              documentType: 'lease_agreement',
              uploadedAt: new Date(),
              uploadedBy: adminUser._id,
            },
          ],
          createdBy: adminUser._id,
        } as any);

        await expect(
          propertyService.archiveClientProperty(testClient.cuid, property.pid, {
            sub: adminUser._id.toString(),
            client: { cuid: testClient.cuid, role: ROLES.ADMIN },
          } as any)
        ).rejects.toThrow(ValidationRequestError);

        // Verify property was not archived
        const propertyCheck = await Property.findById(property._id);
        expect(propertyCheck!.deletedAt).toBeNull();
      });

      // Managers only hold delete:mine — the route allows them through on that grant alone,
      // so the service must enforce actual ownership using the property it already loaded.
      it('lets a manager archive a property they created', async () => {
        const property = await createTestProperty(testClient.cuid, testClient._id, {
          name: 'Manager Owned Property',
        });
        await Property.findByIdAndUpdate(property._id, { createdBy: adminUser._id });

        const result = await propertyService.archiveClientProperty(testClient.cuid, property.pid, {
          sub: adminUser._id.toString(),
          client: { cuid: testClient.cuid, role: ROLES.MANAGER },
        } as any);

        expect(result.success).toBe(true);
      });

      it("denies a manager archiving another manager's property", async () => {
        const property = await createTestProperty(testClient.cuid, testClient._id, {
          name: 'Someone Else Owned Property',
        });
        await Property.findByIdAndUpdate(property._id, { createdBy: new Types.ObjectId() });

        await expect(
          propertyService.archiveClientProperty(testClient.cuid, property.pid, {
            sub: adminUser._id.toString(),
            client: { cuid: testClient.cuid, role: ROLES.MANAGER },
          } as any)
        ).rejects.toThrow(ForbiddenError);

        const propertyCheck = await Property.findById(property._id);
        expect(propertyCheck!.deletedAt).toBeNull();
      });
    }); // End archiveClientProperty
  }); // End Write Operations

  // =========================================================================
  // READ TESTS - Use seeded data once (queries - no mutations)
  // =========================================================================
  describe('Read Operations', () => {
    let _seededData: SeededTestData;
    let testClient: any;
    let adminUser: any;
    let property1: any;
    let property2: any;
    let _property3: any;

    beforeAll(async () => {
      await clearTestDatabase();

      // Create test data
      testClient = await createTestClient();
      adminUser = await createTestUser(testClient.cuid, {
        roles: [ROLES.ADMIN],
        email: `admin-read-${Date.now()}@test.com`,
      });

      // Create multiple properties
      property1 = await createTestProperty(testClient.cuid, testClient._id, {
        name: 'Apartment Complex A',
        propertyType: 'apartment',
      });

      property2 = await createTestProperty(testClient.cuid, testClient._id, {
        name: 'Single Family Home',
        propertyType: 'house',
      });

      _property3 = await createTestProperty(testClient.cuid, testClient._id, {
        name: 'Commercial Building',
        propertyType: 'commercial',
      });

      // Ensure all are approved
      await Property.updateMany(
        { cuid: testClient.cuid },
        { approvalStatus: PropertyApprovalStatusEnum.APPROVED }
      );
    });

    afterAll(async () => {
      await clearTestDatabase();
    });

    describe('getClientProperties', () => {
      it('should return all properties for client with deterministic sorting', async () => {
        const queryParams = {
          pagination: {
            page: 1,
            limit: 10,
            sort: 'asc',
            sortBy: 'name',
          },
          filters: {},
        };

        const result = await propertyService.getClientProperties(
          testClient.cuid,
          {
            sub: adminUser._id.toString(),
            client: { cuid: testClient.cuid, role: ROLES.ADMIN },
          } as any,
          queryParams as any
        );

        expect(result.success).toBe(true);
        expect(result.data.items).toHaveLength(3);
        expect(result.data.pagination).toBeDefined();
        expect(result.data.pagination!.total).toBe(3);
      });

      it('should filter properties by type', async () => {
        const queryParams = {
          pagination: {
            page: 1,
            limit: 10,
            sort: 'asc',
            sortBy: 'name',
          },
          filters: {
            propertyType: ['apartment'],
          },
        };

        const result = await propertyService.getClientProperties(
          testClient.cuid,
          {
            sub: adminUser._id.toString(),
            client: { cuid: testClient.cuid, role: ROLES.ADMIN },
          } as any,
          queryParams as any
        );

        expect(result.success).toBe(true);
        expect(result.data.items).toHaveLength(1);
        expect(result.data.items[0].propertyType).toBe('apartment');
      });

      it('should handle pagination correctly with no duplicate results', async () => {
        const queryParams = {
          pagination: {
            page: 1,
            limit: 2,
            sort: 'asc',
            sortBy: 'name',
          },
          filters: {},
        };

        const result = await propertyService.getClientProperties(
          testClient.cuid,
          {
            sub: adminUser._id.toString(),
            client: { cuid: testClient.cuid, role: ROLES.ADMIN },
          } as any,
          queryParams as any
        );

        expect(result.success).toBe(true);
        expect(result.data.items).toHaveLength(2);
        expect(result.data.pagination!.total).toBe(3);
        expect(result.data.pagination!.totalPages).toBe(2);

        // Get page 2 and verify no duplicates
        const page2Result = await propertyService.getClientProperties(
          testClient.cuid,
          {
            sub: adminUser._id.toString(),
            client: { cuid: testClient.cuid, role: ROLES.ADMIN },
          } as any,
          {
            pagination: {
              page: 2,
              limit: 2,
              sort: 'asc',
              sortBy: 'name',
            },
            filters: {},
          } as any
        );

        // Verify no property IDs are duplicated across pages
        const page1Ids = result.data.items.map((p) => p.pid);
        const page2Ids = page2Result.data.items.map((p) => p.pid);
        const duplicates = page1Ids.filter((id) => page2Ids.includes(id));
        expect(duplicates).toHaveLength(0);
      });

      it('should use default sort when sortBy is undefined', async () => {
        const queryParams = {
          pagination: {
            page: 1,
            limit: 10,
            sort: 'asc',
            sortBy: undefined, // No sortBy specified
          },
          filters: {},
        };

        const result = await propertyService.getClientProperties(
          testClient.cuid,
          {
            sub: adminUser._id.toString(),
            client: { cuid: testClient.cuid, role: ROLES.ADMIN },
          } as any,
          queryParams as any
        );

        expect(result.success).toBe(true);
        expect(result.data.items).toHaveLength(3);
        // Should default to createdAt sorting with deterministic order
        expect(result.data.pagination).toBeDefined();
      });

      it('should filter properties by searchTerm matching name', async () => {
        const queryParams = {
          pagination: { page: 1, limit: 10, sort: 'asc', sortBy: 'name' },
          filters: { searchTerm: 'Apartment' },
        };

        const result = await propertyService.getClientProperties(
          testClient.cuid,
          {
            sub: adminUser._id.toString(),
            client: { cuid: testClient.cuid, role: ROLES.ADMIN },
          } as any,
          queryParams as any
        );

        expect(result.success).toBe(true);
        expect(result.data.items).toHaveLength(1);
        expect(result.data.items[0].name).toBe('Apartment Complex A');
      });

      it('should return no properties for a non-matching searchTerm', async () => {
        const queryParams = {
          pagination: { page: 1, limit: 10, sort: 'asc', sortBy: 'name' },
          filters: { searchTerm: 'zzznomatch' },
        };

        const result = await propertyService.getClientProperties(
          testClient.cuid,
          {
            sub: adminUser._id.toString(),
            client: { cuid: testClient.cuid, role: ROLES.ADMIN },
          } as any,
          queryParams as any
        );

        expect(result.success).toBe(true);
        expect(result.data.items).toHaveLength(0);
      });
      it('should strip financial fields for security department staff', async () => {
        // Assign security user to properties so they're visible
        await Property.updateMany(
          { cuid: testClient.cuid },
          { $addToSet: { assignedStaff: adminUser._id } }
        );

        const queryParams = {
          pagination: { page: 1, limit: 10, sort: 'asc', sortBy: 'name' },
          filters: {},
        };

        const result = await propertyService.getClientProperties(
          testClient.cuid,
          {
            sub: adminUser._id.toString(),
            client: { cuid: testClient.cuid, role: ROLES.STAFF },
            employeeInfo: { department: EmployeeDepartment.SECURITY },
          } as any,
          queryParams as any
        );

        expect(result.success).toBe(true);
        expect(result.data.items.length).toBeGreaterThan(0);

        const item = result.data.items[0] as any;
        // Physical/access fields should be present
        expect(item.name).toBeDefined();
        expect(item.address).toBeDefined();
        expect(item.operationalStatus).toBeDefined();
        expect(item.propertyType).toBeDefined();
        // Financial/internal fields should be stripped
        expect(item.fees).toBeUndefined();
        expect(item.financialDetails).toBeUndefined();
        expect(item.notes).toBeUndefined();
        expect(item.authorization).toBeUndefined();
        expect(item.approvalDetails).toBeUndefined();
      });

      it('should return full property data for non-security staff', async () => {
        const queryParams = {
          pagination: { page: 1, limit: 10, sort: 'asc', sortBy: 'name' },
          filters: {},
        };

        const result = await propertyService.getClientProperties(
          testClient.cuid,
          {
            sub: adminUser._id.toString(),
            client: { cuid: testClient.cuid, role: ROLES.STAFF },
            employeeInfo: { department: EmployeeDepartment.OPERATIONS },
          } as any,
          queryParams as any
        );

        expect(result.success).toBe(true);
        const item = result.data.items[0] as any;
        // Operations staff get full data — fees object should be present (even if values are zero)
        expect(item.name).toBeDefined();
        expect(item.fees).toBeDefined();
      });
    }); // End getClientProperties

    describe('getClientProperty', () => {
      it('should return single property with unit info', async () => {
        const result = await propertyService.getClientProperty(testClient.cuid, property1.pid, {
          sub: adminUser._id.toString(),
          client: { cuid: testClient.cuid, role: ROLES.ADMIN },
        } as any);

        expect(result.success).toBe(true);
        expect(result.data.property).toBeDefined();
        expect(result.data.property?.pid).toBe(property1.pid);
        expect(result.data.property?.name).toBe('Apartment Complex A');
        expect(result.data.unitInfo).toBeDefined();
      });

      it('should throw error for non-existent property', async () => {
        await expect(
          propertyService.getClientProperty(testClient.cuid, 'non-existent-pid', {
            sub: adminUser._id.toString(),
            client: { cuid: testClient.cuid, role: ROLES.ADMIN },
          } as any)
        ).rejects.toThrow(NotFoundError);
      });

      it('should strip financial data and omit unitInfo/metrics for security department staff', async () => {
        // Assign security user to property so it's accessible
        await Property.updateOne(
          { pid: property1.pid },
          { $addToSet: { assignedStaff: adminUser._id } }
        );

        const result = await propertyService.getClientProperty(testClient.cuid, property1.pid, {
          sub: adminUser._id.toString(),
          client: { cuid: testClient.cuid, role: ROLES.STAFF },
          employeeInfo: { department: EmployeeDepartment.SECURITY },
        } as any);

        expect(result.success).toBe(true);

        const property = result.data.property as any;
        // Basic access fields present
        expect(property.name).toBe('Apartment Complex A');
        expect(property.address).toBeDefined();
        expect(property.operationalStatus).toBeDefined();
        // Financial/internal fields stripped
        expect(property.fees).toBeUndefined();
        expect(property.financialDetails).toBeUndefined();
        expect(property.notes).toBeUndefined();
        expect(property.authorization).toBeUndefined();
        // Units visible for security (physical layout), metrics hidden
        expect(result.data.unitInfo).toBeDefined();
        expect(result.data.metrics).toBeUndefined();
      });

      it('should return full detail including unitInfo and metrics for admin', async () => {
        const result = await propertyService.getClientProperty(testClient.cuid, property1.pid, {
          sub: adminUser._id.toString(),
          client: { cuid: testClient.cuid, role: ROLES.ADMIN },
        } as any);

        expect(result.success).toBe(true);
        expect(result.data.property).toBeDefined();
        expect(result.data.unitInfo).toBeDefined();
      });

      it("gives a current tenant only their property's basics, never portfolio data", async () => {
        const tenantUserId = new Types.ObjectId();
        await Lease.create({
          luid: `lease-tenant-view-${Date.now()}`,
          leaseNumber: `LEASE-TENANT-VIEW-${Date.now()}`,
          cuid: testClient.cuid,
          tenantId: tenantUserId,
          property: { id: property1._id, address: property1.address.fullAddress },
          status: LeaseStatus.DRAFT,
          duration: { startDate: new Date(), endDate: new Date(Date.now() + 365 * 86400000) },
          fees: {
            rentAmount: 1000,
            securityDeposit: 1000,
            rentDueDay: 1,
            currency: 'USD',
            acceptedPaymentMethod: 'e-transfer',
          },
          createdBy: adminUser._id,
        });

        const result = await propertyService.getClientProperty(
          testClient.cuid,
          property1.pid,
          {
            sub: tenantUserId.toString(),
            client: { cuid: testClient.cuid, role: ROLES.TENANT },
            clients: [{ cuid: testClient.cuid }],
          } as any,
          ['all']
        );

        const property = result.data.property as any;
        expect(property.name).toBe('Apartment Complex A');
        expect(property.address).toBeDefined();
        expect(property.financialDetails).toBeUndefined();
        expect(property.fees).toBeUndefined();
        expect(property.assignedStaff).toBeUndefined();
        expect(property.documents).toBeUndefined();
        expect(result.data.metrics).toBeUndefined();
        expect(result.data.unitInfo).toBeUndefined();
        expect(result.data).not.toHaveProperty('paymentHistory');
        expect(result.data).not.toHaveProperty('leaseHistory');
        expect(result.data).not.toHaveProperty('maintenanceHistory');
        expect(result.data).not.toHaveProperty('inspectionHistory');
      });

      describe('jurisdiction compliance', () => {
        const asAdmin = () =>
          ({
            sub: adminUser._id.toString(),
            client: { cuid: testClient.cuid, role: ROLES.ADMIN },
          }) as any;

        it('includes supported compliance for an Ontario property', async () => {
          const prop = await createTestProperty(testClient.cuid, testClient._id);
          await Property.updateOne({ pid: prop.pid }, { 'address.state': 'Ontario' });

          const result = await propertyService.getClientProperty(
            testClient.cuid,
            prop.pid,
            asAdmin()
          );

          expect(result.data.compliance?.isSupported).toBe(true);
          expect(result.data.compliance?.jurisdiction?.code).toBe('ON');
          expect(result.data.compliance?.rentIncreaseRules?.noticeForm).toBe('N1');
          expect(result.data.compliance?.forms.length).toBeGreaterThan(0);
        });

        it('marks compliance unsupported for a US-state property', async () => {
          const prop = await createTestProperty(testClient.cuid, testClient._id);
          await Property.updateOne({ pid: prop.pid }, { 'address.state': 'Texas' });

          const result = await propertyService.getClientProperty(
            testClient.cuid,
            prop.pid,
            asAdmin()
          );

          expect(result.data.compliance?.isSupported).toBe(false);
          expect(result.data.compliance?.jurisdiction).toBeNull();
        });

        it('returns unsupported compliance when the property has no state', async () => {
          const prop = await createTestProperty(testClient.cuid, testClient._id);
          await Property.updateOne({ pid: prop.pid }, { $unset: { 'address.state': '' } });

          const result = await propertyService.getClientProperty(
            testClient.cuid,
            prop.pid,
            asAdmin()
          );

          expect(result.data.compliance?.isSupported).toBe(false);
          expect(result.data.compliance?.jurisdiction).toBeNull();
        });

        it('getComplianceByState resolves a province without a saved property', async () => {
          const ontario = await propertyService.getComplianceByState(testClient.cuid, 'Ontario');
          expect(ontario.data.compliance.isSupported).toBe(true);
          expect(ontario.data.compliance.jurisdiction?.code).toBe('ON');

          const texas = await propertyService.getComplianceByState(testClient.cuid, 'Texas');
          expect(texas.data.compliance.isSupported).toBe(false);
        });
      });
    }); // End getClientProperty

    describe('getPendingApprovals', () => {
      it('should return only pending properties', async () => {
        // Create pending property
        const pendingProperty = await createTestProperty(testClient.cuid, testClient._id, {
          name: 'Pending Property',
        });
        await Property.findByIdAndUpdate(pendingProperty._id, {
          approvalStatus: PropertyApprovalStatusEnum.PENDING,
        });

        const result = await propertyService.getPendingApprovals(
          testClient.cuid,
          {
            sub: adminUser._id.toString(),
            client: { cuid: testClient.cuid, role: ROLES.ADMIN },
          } as any,
          { page: 1, limit: 10 }
        );

        expect(result.success).toBe(true);
        expect(result.data.items).toHaveLength(1);
        expect(result.data.items[0].approvalStatus).toBe('pending');
      });
    }); // End getPendingApprovals

    describe('getUnitInfoForProperty', () => {
      it('should return unit info for multi-unit property', async () => {
        // Create units for property1
        await createTestPropertyUnit(testClient.cuid, property1._id, {
          unitNumber: '101',
          status: 'available',
        });
        await createTestPropertyUnit(testClient.cuid, property1._id, {
          unitNumber: '102',
          status: 'occupied',
        });

        const propertyDoc = await Property.findById(property1._id);
        const unitInfo = await propertyService.getUnitInfoForProperty(propertyDoc!);

        expect(unitInfo).toBeDefined();
        expect(unitInfo.totalUnits).toBe(2);
        expect(unitInfo.maxAllowedUnits).toBe(property1.maxAllowedUnits);
        expect(unitInfo.unitStats).toBeDefined();
        expect(unitInfo.unitStats.available).toBeGreaterThanOrEqual(0);
      });

      it('should return stats for single-unit property', async () => {
        const propertyDoc = await Property.findById(property2._id);
        const unitInfo = await propertyService.getUnitInfoForProperty(propertyDoc!);

        expect(unitInfo).toBeDefined();
        expect(unitInfo.totalUnits).toBe(1);
        expect(unitInfo.maxAllowedUnits).toBe(1);
        expect(unitInfo.canAddUnit).toBe(false);
      });
    }); // End getUnitInfoForProperty

    describe('getLeaseableProperties', () => {
      it('should return available properties for leasing', async () => {
        // Ensure properties are available
        await Property.updateMany(
          { cuid: testClient.cuid },
          { operationalStatus: 'available', approvalStatus: PropertyApprovalStatusEnum.APPROVED }
        );

        const result = await propertyService.getLeaseableProperties(
          testClient.cuid,
          {
            sub: adminUser._id.toString(),
            client: { cuid: testClient.cuid, role: ROLES.ADMIN },
          } as any,
          false
        );

        expect(result.success).toBe(true);
        expect(result.data.items.length).toBeGreaterThan(0);
        expect(result.data.metadata).toBeDefined();
      });

      it('flags properties that fail the leasing ownership checks, reading the hidden fields', async () => {
        // The test factory gives every property an active agreement; each case sets its own
        const blockedReasonOf = async (overrides: Record<string, unknown>) => {
          const property = await createTestProperty(testClient.cuid, testClient._id, {
            propertyType: 'house',
            operationalStatus: 'available',
          });
          await Property.collection.updateOne(
            { _id: property._id },
            { $unset: { authorization: '' } }
          );
          await Property.collection.updateOne({ _id: property._id }, { $set: overrides });

          const result = await propertyService.getLeaseableProperties(
            testClient.cuid,
            {
              sub: adminUser._id.toString(),
              client: { cuid: testClient.cuid, role: ROLES.ADMIN },
            } as any,
            false
          );
          return result.data.items.find((item: any) => item.pid === property.pid)
            ?.leasingBlockedReason;
        };
        const future = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);

        // imported (or new) and not yet reviewed
        expect(
          await blockedReasonOf({
            verificationStatus: 'unverified',
            owner: { type: 'company_owned' },
          })
        ).toBe('ownership_unverified');
        // an active grace period is enough
        expect(
          await blockedReasonOf({
            verificationStatus: 'unverified',
            owner: { type: 'company_owned' },
            verificationGracePeriod: { expiresAt: future, grantedBy: adminUser._id },
          })
        ).toBeNull();
        // external owner with no management agreement
        expect(
          await blockedReasonOf({
            verificationStatus: 'verified',
            owner: { type: 'external_owner', name: 'Owner' },
          })
        ).toBe('management_not_authorized');
        expect(
          await blockedReasonOf({
            verificationStatus: 'verified',
            owner: { type: 'external_owner', name: 'Owner' },
            authorization: { isActive: true, expiresAt: future },
          })
        ).toBeNull();
      });

      it('should include units when fetchUnits is true', async () => {
        // Create units for apartment property
        await createTestPropertyUnit(testClient.cuid, property1._id, {
          unitNumber: '201',
          status: 'available',
        });

        await Property.findByIdAndUpdate(property1._id, {
          operationalStatus: 'available',
          approvalStatus: PropertyApprovalStatusEnum.APPROVED,
        });

        const result = await propertyService.getLeaseableProperties(
          testClient.cuid,
          {
            sub: adminUser._id.toString(),
            client: { cuid: testClient.cuid, role: ROLES.ADMIN },
          } as any,
          true // fetch units
        );

        expect(result.success).toBe(true);
        const apartmentProperty = result.data.items.find((p) => p.propertyType === 'apartment');
        if (apartmentProperty) {
          expect(apartmentProperty.units).toBeDefined();
        }
      });
    }); // End getLeaseableProperties
  }); // End Read Operations
});
