import { Types } from 'mongoose';
import { UserService } from '@services/user/user.service';
import { ROLES } from '@shared/constants/roles.constants';
import { EventTypes } from '@interfaces/events.interface';
import { LeaseService } from '@services/lease/lease.service';
import { ValidationRequestError } from '@shared/customErrors';
import { VendorService } from '@services/vendor/vendor.service';
import { LeasePdfService } from '@services/lease/leasePdf.service';
import { InspectionStatus } from '@interfaces/inspection.interface';
import { LeaseRenewalService } from '@services/lease/leaseRenewal.service';
import { PermissionService } from '@services/permission/permission.service';
import { InvitationService } from '@services/invitation/invitation.service';
import { LeaseDocumentService } from '@services/lease/leaseDocument.service';
import { LeaseSignatureService } from '@services/lease/leaseSignature.service';
import { EventEmitterService } from '@services/eventEmitter/eventsEmitter.service';
import { MaintenanceRequestStatus } from '@interfaces/maintenanceRequest.interface';
import { ILeaseESignatureStatusEnum, LeaseStatus, LeaseType } from '@interfaces/lease.interface';
import {
  PaymentRecordStatus,
  PaymentRecordType,
  PaymentMethod,
} from '@interfaces/payments.interface';
import {
  mockSubscriptionService,
  mockQueueFactory,
  mockEmailQueue,
  mockQueue,
} from '@tests/setup/externalMocks';
import {
  FacilityLedgerEntry,
  MaintenanceRequest,
  PropertyUnit,
  Inspection,
  Property,
  Payment,
  Profile,
  Client,
  Vendor,
  Lease,
  User,
} from '@models/index';
import {
  MaintenanceRequestDAO,
  FacilityLedgerDAO,
  PropertyUnitDAO,
  InspectionDAO,
  InvitationDAO,
  PropertyDAO,
  PaymentDAO,
  ProfileDAO,
  ClientDAO,
  VendorDAO,
  LeaseDAO,
  UserDAO,
} from '@dao/index';

import {
  createTestPropertyUnit,
  setupAllExternalMocks,
  createTestManagerUser,
  createTestTenantUser,
  createTestAdminUser,
  createTestProperty,
  clearTestDatabase,
  createTestProfile,
  createTestClient,
  createTestUser,
  SeededTestData,
  seedTestData,
} from '../../helpers';

const daysFromToday = (days: number) => new Date(Date.now() + days * 24 * 60 * 60 * 1000);

// The multipart 'signedDocument' file as scanFile hands it to the service
const signedLeaseFile = (originalFileName = 'signed-lease.pdf') =>
  ({
    fieldName: 'signedDocument',
    mimeType: 'application/pdf',
    path: `/tmp/${originalFileName}`,
    originalFileName,
    filename: originalFileName,
    fileSize: 2048,
    uploadedBy: '',
    status: 'pending',
    uploadedAt: new Date(),
  }) as any;

const setupServices = () => {
  const userDAO = new UserDAO({ userModel: User });
  const clientDAO = new ClientDAO({ clientModel: Client, userModel: User });
  const profileDAO = new ProfileDAO({ profileModel: Profile });
  const propertyUnitDAO = new PropertyUnitDAO({ propertyUnitModel: PropertyUnit });
  const propertyDAO = new PropertyDAO({ propertyModel: Property, propertyUnitDAO });
  const vendorDAO = new VendorDAO({ vendorModel: Vendor });
  const leaseDAO = new LeaseDAO({ leaseModel: Lease });
  const invitationDAO = new InvitationDAO();

  const userCache = {
    getUserDetail: jest.fn().mockResolvedValue({ success: false, data: null }),
    cacheUserDetail: jest.fn().mockResolvedValue(undefined),
    getFilteredUsers: jest.fn().mockResolvedValue({ success: false, data: null }),
    saveFilteredUsers: jest.fn().mockResolvedValue(undefined),
    invalidateUserDetail: jest.fn().mockResolvedValue(undefined),
    invalidateUserLists: jest.fn().mockResolvedValue(undefined),
  } as any;

  const leaseCache = {
    getLease: jest.fn().mockResolvedValue({ success: false, data: null }),
    cacheLease: jest.fn().mockResolvedValue(undefined),
    invalidateLease: jest.fn().mockResolvedValue(undefined),
    getClientLeases: jest.fn().mockResolvedValue({ success: false, data: null }),
    saveClientLeases: jest.fn().mockResolvedValue(undefined),
    invalidateLeaseLists: jest.fn().mockResolvedValue(undefined),
  } as any;

  const permissionService = new PermissionService();

  const eventsRegistry = {
    trackEvent: jest.fn().mockResolvedValue(undefined),
    getEventLog: jest.fn().mockResolvedValue([]),
    registerEvent: jest.fn().mockResolvedValue(undefined),
    registerEvents: jest.fn().mockResolvedValue(undefined),
  } as any;

  const emitterService = new EventEmitterService({ eventsRegistry });

  const vendorService = new VendorService({
    vendorDAO,
    clientDAO,
    userDAO,
    profileDAO,
    permissionService,
    queueFactory: mockQueueFactory as any,
    emitterService,
  } as any);

  const userService = new UserService({
    s3Service: { signFileUrls: jest.fn(async (items: any[]) => items) } as any,
    propertyUnitDAO,
    inspectionDAO: {} as any,
    clientDAO,
    userDAO,
    propertyDAO,
    profileDAO,
    userCache,
    permissionService,
    vendorService,
    leaseDAO,
    paymentDAO: {} as any,
    subscriptionDAO: {} as any,
    paymentProcessorDAO: {} as any,
    emitterService,
    maintenanceRequestDAO: {} as any,
    queueFactory: { getQueue: jest.fn().mockReturnValue({ addToEmailQueue: jest.fn() }) } as any,
  });

  const mailerService = {
    sendEmail: jest.fn().mockResolvedValue({ success: true }),
  } as any;

  const notificationService = {
    handlePropertyUpdateNotifications: jest.fn().mockResolvedValue(undefined),
    notifyApprovalDecision: jest.fn().mockResolvedValue(undefined),
    createNotification: jest.fn().mockResolvedValue(undefined),
    createNotificationFromTemplate: jest.fn().mockResolvedValue(undefined),
    notifyLeaseLifecycleEvent: jest.fn().mockResolvedValue(undefined),
    hasLeaseExpiryNoticeBeenSent: jest.fn().mockResolvedValue(false),
    notifySystemError: jest.fn().mockResolvedValue(undefined),
  } as any;

  const pdfGeneratorService = {
    generatePdf: jest.fn().mockResolvedValue({ success: true, pdfBuffer: Buffer.from('pdf') }),
  } as any;

  const mediaUploadService = {
    uploadFile: jest
      .fn()
      .mockResolvedValue({ success: true, data: { url: 'https://test.com/file.pdf' } }),
    // Echoes each scanned file back as an S3 upload result
    uploadRequestFiles: jest.fn(async (req: { scannedFiles?: any[] }, resource: any) =>
      (req.scannedFiles ?? []).map((file, index) => ({
        resourceId: resource.resourceId,
        fieldName: resource.fieldName,
        publicuid: resource.resourceId,
        filename: file.originalFileName,
        key: `lease/${file.originalFileName}|||${resource.resourceId}|||_${Date.now()}${index}.pdf`,
        url: `https://s3.test/${file.originalFileName}`,
        mimeType: file.mimeType,
        size: file.fileSize,
      }))
    ),
    removeUploadedFiles: jest.fn().mockResolvedValue(undefined),
  } as any;

  const boldSignService = {
    sendDocumentForSignature: jest.fn().mockResolvedValue({ success: true, documentId: 'doc123' }),
    getSignatureStatus: jest.fn().mockResolvedValue({ success: true, status: 'completed' }),
  } as any;

  const invitationService = new InvitationService({
    invitationDAO,
    userDAO,
    clientDAO,
    profileDAO,
    mailerService,
    queueFactory: mockQueueFactory as any,
    emitterService,
  } as any);

  // Create lease sub-services
  const leaseRenewalService = new LeaseRenewalService({
    notificationService,
    invitationService,
    emitterService,
    invitationDAO,
    propertyUnitDAO,
    propertyDAO,
    profileDAO,
    clientDAO,
    userService,
    leaseDAO,
    userDAO,
    leaseCache,
    queueFactory: mockQueueFactory as any,
  } as any);

  const leaseDocumentService = new LeaseDocumentService({
    leaseDAO,
  } as any);

  const leasePdfService = new LeasePdfService({
    subscriptionService: mockSubscriptionService as any,
    leaseDAO,
    clientDAO,
    profileDAO,
    leaseCache,
    propertyDAO,
    propertyUnitDAO,
    pdfGeneratorService,
    mediaUploadService,
    emitterService,
    queueFactory: mockQueueFactory as any,
  } as any);

  const leaseSignatureService = new LeaseSignatureService({
    notificationService,
    emitterService,
    boldSignService,
    propertyUnitDAO,
    queueFactory: mockQueueFactory as any,
    propertyDAO,
    leaseCache,
    profileDAO,
    clientDAO,
    leaseDAO,
    sseService: { sendToUser: jest.fn().mockReturnValue(Promise.resolve(true)) } as any,
  });

  const leaseService = new LeaseService({
    subscriptionService: mockSubscriptionService as any,
    s3Service: {
      signFileUrls: jest.fn(async (items: any[]) => {
        items.forEach((item) => {
          if (item.key) item.url = `https://signed/${item.key}`;
        });
        return items;
      }),
      getSignedUrl: jest.fn(),
    } as any,
    leaseDAO,
    userDAO,
    clientDAO,
    profileDAO,
    propertyDAO,
    propertyUnitDAO,
    invitationDAO,
    userService,
    invitationService,
    notificationService,
    mediaUploadService,
    boldSignService,
    mailerService,
    queueFactory: mockQueueFactory as any,
    emitterService,
    leaseCache,
    smsService: { sendToUser: jest.fn().mockResolvedValue({}) } as any,
    leaseRenewalService,
    leaseDocumentService,
    leasePdfService,
    leaseSignatureService,
    paymentDAO: {
      findByLease: jest.fn().mockResolvedValue({ items: [], pagination: {} }),
      list: jest.fn().mockResolvedValue({ items: [], pagination: {} }),
      updateMany: jest.fn().mockResolvedValue({ modifiedCount: 0 }),
      countDocuments: (filter: Record<string, unknown>) =>
        new PaymentDAO({ paymentModel: Payment }).countDocuments(filter),
    } as any,
    inspectionDAO: new InspectionDAO({ inspectionModel: Inspection }),
    maintenanceRequestDAO: new MaintenanceRequestDAO({
      maintenanceRequestModel: MaintenanceRequest,
    }),
    facilityLedgerDAO: new FacilityLedgerDAO({ facilityLedgerEntryModel: FacilityLedgerEntry }),
  } as any);

  return {
    leaseService,
    leasePdfService,
    leaseRenewalService,
    mediaUploadService,
    emitterService,
    leaseDAO,
    userDAO,
    clientDAO,
    profileDAO,
    propertyDAO,
    propertyUnitDAO,
    invitationDAO,
  };
};

describe('LeaseService Integration Tests - Write Operations', () => {
  let leaseService: LeaseService;
  let leasePdfService: LeasePdfService;
  let _leaseDAO: LeaseDAO;

  beforeAll(async () => {
    setupAllExternalMocks();

    // Ensure Lease model indexes are built before running tests
    // This prevents WriteConflict errors during transactions
    await Lease.init();

    const services = setupServices();
    leaseService = services.leaseService;
    leasePdfService = services.leasePdfService;
    _leaseDAO = services.leaseDAO;
  });

  beforeEach(async () => {
    await clearTestDatabase();
  });
  describe('createLease', () => {
    it('should create a lease successfully for single-family property', async () => {
      const client = await createTestClient();
      const manager = await createTestManagerUser(client.cuid, client._id);
      const tenant = await createTestTenantUser(client.cuid, client._id);

      const property = await createTestProperty(client.cuid, client._id, {
        propertyType: 'house',
      });

      // Update property to be approved and authorized
      await Property.findByIdAndUpdate(property._id, {
        approvalStatus: 'approved',
        owner: { type: 'company_owned' },
        authorization: { isActive: true },
      });

      const leaseData = {
        tenantInfo: {
          uid: tenant.uid,
        },
        property: {
          pid: property.pid,
          address: property.address.fullAddress,
        },
        duration: {
          startDate: new Date('2025-01-01'),
          endDate: new Date('2026-01-01'),
        },
        fees: {
          rentAmount: 150000, // in cents
          securityDeposit: 300000,
          rentDueDay: 1,
          currency: 'USD',
          acceptedPaymentMethod: 'e-transfer',
        },
        type: LeaseType.FIXED_TERM,
        leaseNumber: `LEASE-TEST-${Date.now()}`,
      };

      const mockContext = {
        currentuser: {
          uid: manager.uid,
          sub: manager._id.toString(),
          client: {
            cuid: client.cuid,
            role: ROLES.MANAGER,
          },
        },
      } as any;

      const result = await leaseService.createLease(client.cuid, leaseData as any, mockContext);

      expect(result.success).toBe(true);
      expect(result.data).toBeDefined();
      expect(result.data.luid).toBeDefined();
      expect(result.data.status).toBe(LeaseStatus.READY_FOR_SIGNATURE); // Auto-approved → ready for signature
      expect(result.data.approvalStatus).toBe('approved'); // Manager auto-approves

      // Verify lease was saved to database
      const savedLease = await Lease.findOne({ luid: result.data.luid });
      expect(savedLease).toBeDefined();
      expect(savedLease!.tenantId.toString()).toBe(tenant._id.toString());
    });

    describe('yearly rent', () => {
      // Rent paid yearly is a Nigerian-market option (MARKET_RULES)
      const createYearly = async (fees: Record<string, unknown>, country = 'Nigeria') => {
        const client = await createTestClient();
        const manager = await createTestManagerUser(client.cuid, client._id);
        const tenant = await createTestTenantUser(client.cuid, client._id);
        const property = await createTestProperty(client.cuid, client._id, {
          propertyType: 'house',
        });
        await Property.findByIdAndUpdate(property._id, {
          approvalStatus: 'approved',
          owner: { type: 'company_owned' },
          authorization: { isActive: true },
          'address.country': country,
        });

        return leaseService.createLease(
          client.cuid,
          {
            tenantInfo: { uid: tenant.uid },
            property: { pid: property.pid, address: property.address.fullAddress },
            duration: { startDate: new Date('2025-01-01'), endDate: new Date('2026-01-01') },
            // Money input is in major units, like the lease form sends it
            fees: {
              rentAmount: 1,
              securityDeposit: 0,
              rentDueDay: 1,
              currency: 'USD',
              acceptedPaymentMethod: 'bank-transfer',
              paymentFrequency: 'annual',
              annualRentAmount: 24000,
              paymentInstructions: 'Wire to account 0123456789',
              ...fees,
            },
            type: LeaseType.FIXED_TERM,
          } as any,
          {
            currentuser: {
              uid: manager.uid,
              sub: manager._id.toString(),
              client: { cuid: client.cuid, role: ROLES.MANAGER },
            },
          } as any
        );
      };

      it('stores the annual rent and sets the monthly rent to annual / 12', async () => {
        const result = await createYearly({});

        const saved = await Lease.findOne({ luid: result.data.luid }).lean();
        expect(saved!.fees.paymentFrequency).toBe('annual');
        expect(saved!.fees.annualRentAmount).toBe(2_400_000);
        expect(saved!.fees.rentAmount).toBe(200_000);
        expect(saved!.fees.acceptedPaymentMethod).toBe('bank-transfer');
        expect(saved!.fees.paymentInstructions).toBe('Wire to account 0123456789');
      });

      it('rejects rent paid yearly for a property outside those markets', async () => {
        await expect(createYearly({}, 'Canada')).rejects.toMatchObject({
          errorInfo: { 'fees.paymentFrequency': expect.any(Array) },
        });
      });

      it('rejects a percentage late fee on a yearly lease', async () => {
        await expect(
          createYearly({ lateFeeType: 'percentage', lateFeePercentage: 5 })
        ).rejects.toMatchObject({ errorInfo: { 'fees.lateFeeType': expect.any(Array) } });
      });
    });

    describe('provincial lease rules', () => {
      const setupProvinceLease = async (state: string) => {
        const client = await createTestClient();
        const manager = await createTestManagerUser(client.cuid, client._id);
        const tenant = await createTestTenantUser(client.cuid, client._id);
        const property = await createTestProperty(client.cuid, client._id, {
          propertyType: 'house',
        });
        await Property.findByIdAndUpdate(property._id, {
          approvalStatus: 'approved',
          owner: { type: 'company_owned' },
          authorization: { isActive: true },
          'address.state': state,
          'address.country': 'Canada',
        });
        const context = {
          request: { params: { cuid: client.cuid } },
          currentuser: {
            uid: manager.uid,
            sub: manager._id.toString(),
            client: { cuid: client.cuid, role: ROLES.MANAGER },
          },
        } as any;
        const create = (fees: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
          leaseService.createLease(
            client.cuid,
            {
              tenantInfo: { uid: tenant.uid },
              property: { pid: property.pid, address: property.address.fullAddress },
              duration: { startDate: new Date('2025-01-01'), endDate: new Date('2026-01-01') },
              // Money input is in major units; rent is $2,000
              fees: {
                rentAmount: 2000,
                securityDeposit: 0,
                rentDueDay: 1,
                currency: 'USD',
                acceptedPaymentMethod: 'e-transfer',
                ...fees,
              },
              type: LeaseType.FIXED_TERM,
              ...extra,
            } as any,
            context
          );
        return { client, context, create };
      };

      it('rejects late fees and pet deposits on an Ontario lease', async () => {
        const { create } = await setupProvinceLease('Ontario');
        await expect(create({ lateFeeAmount: 50 })).rejects.toMatchObject({
          errorInfo: { 'fees.lateFeeAmount': expect.any(Array) },
        });
        await expect(
          create({}, { petPolicy: { allowed: true, deposit: 300 } })
        ).rejects.toMatchObject({ errorInfo: { 'petPolicy.deposit': expect.any(Array) } });
      });

      it('allows an Ontario rent deposit of one month and rejects more', async () => {
        const { create } = await setupProvinceLease('ON');
        await expect(create({ securityDeposit: 2000 })).resolves.toMatchObject({ success: true });
        await expect(create({ securityDeposit: 2001 })).rejects.toMatchObject({
          errorInfo: { 'fees.securityDeposit': expect.any(Array) },
        });
      });

      it('caps BC late fees at $25', async () => {
        const { create } = await setupProvinceLease('British Columbia');
        await expect(create({ lateFeeAmount: 25, securityDeposit: 1000 })).resolves.toMatchObject({
          success: true,
        });
        await expect(create({ lateFeeAmount: 30 })).rejects.toMatchObject({
          errorInfo: { 'fees.lateFeeAmount': expect.any(Array) },
        });
      });

      it('does not apply the rules to a commercial lease', async () => {
        const { create } = await setupProvinceLease('Ontario');
        await expect(
          create({ lateFeeAmount: 50 }, { templateType: 'commercial-office' })
        ).resolves.toMatchObject({ success: true });
      });

      it('rejects an update that adds a late fee to an Ontario lease', async () => {
        const { create, context } = await setupProvinceLease('Ontario');
        const created = await create({});

        await expect(
          leaseService.updateLease(context, created.data.luid, {
            fees: { lateFeeAmount: 50 },
          } as any)
        ).rejects.toMatchObject({ errorInfo: { 'fees.lateFeeAmount': expect.any(Array) } });
      });

      it('prints the province and Ontario deposit wording in both lease previews', async () => {
        const { client, create } = await setupProvinceLease('Ontario');
        const created = await create({ securityDeposit: 2000 });

        for (const preview of [
          await leaseService.generateLeasePreview(client.cuid, created.data.luid),
          await leasePdfService.generateLeasePreview(client.cuid, created.data.luid),
        ]) {
          expect(preview).toMatchObject({
            jurisdiction: 'Ontario, Canada',
            securityDepositLabel: "Last Month's Rent Deposit",
            securityDepositClause: expect.any(String),
            paymentMethodNotice: expect.any(String),
          });
        }
      });
    });

    it('should store pet fees in cents (input in major units, like fees)', async () => {
      const client = await createTestClient();
      const manager = await createTestManagerUser(client.cuid, client._id);
      const tenant = await createTestTenantUser(client.cuid, client._id);
      const property = await createTestProperty(client.cuid, client._id, {
        propertyType: 'house',
      });
      await Property.findByIdAndUpdate(property._id, {
        approvalStatus: 'approved',
        owner: { type: 'company_owned' },
        authorization: { isActive: true },
      });

      const result = await leaseService.createLease(
        client.cuid,
        {
          tenantInfo: { uid: tenant.uid },
          property: { pid: property.pid, address: property.address.fullAddress },
          duration: { startDate: new Date('2025-01-01'), endDate: new Date('2026-01-01') },
          fees: {
            rentAmount: 1500,
            securityDeposit: 3000,
            rentDueDay: 1,
            currency: 'USD',
            acceptedPaymentMethod: 'e-transfer',
          },
          petPolicy: { allowed: true, maxPets: 1, deposit: 400, monthlyFee: 50 },
          type: LeaseType.FIXED_TERM,
          leaseNumber: `LEASE-PETCREATE-${Date.now()}`,
        } as any,
        {
          currentuser: {
            uid: manager.uid,
            sub: manager._id.toString(),
            client: { cuid: client.cuid, role: ROLES.MANAGER },
          },
        } as any
      );

      const savedLease = await Lease.findOne({ luid: result.data.luid });
      expect(savedLease!.fees.rentAmount).toBe(150000);
      expect(savedLease!.petPolicy?.deposit).toBe(40000);
      expect(savedLease!.petPolicy?.monthlyFee).toBe(5000);
    });

    it('should require unitId for apartment properties', async () => {
      const client = await createTestClient();
      const manager = await createTestManagerUser(client.cuid, client._id);
      const tenant = await createTestTenantUser(client.cuid, client._id);

      const property = await createTestProperty(client.cuid, client._id, {
        propertyType: 'apartment',
        maxAllowedUnits: 10,
      });

      await Property.findByIdAndUpdate(property._id, {
        approvalStatus: 'approved',
        owner: { type: 'company_owned' },
        authorization: { isActive: true },
      });

      const leaseData = {
        tenantInfo: {
          uid: tenant.uid,
        },
        property: {
          pid: property.pid,
          address: property.address.fullAddress,
          // Missing unit puid
        },
        duration: {
          startDate: new Date('2025-01-01'),
          endDate: new Date('2026-01-01'),
        },
        fees: {
          rentAmount: 150000,
          securityDeposit: 300000,
          rentDueDay: 1,
          currency: 'USD',
          acceptedPaymentMethod: 'e-transfer',
        },
        type: LeaseType.FIXED_TERM,
        leaseNumber: `LEASE-TEST-${Date.now()}`,
      };

      const mockContext = {
        currentuser: {
          uid: manager.uid,
          sub: manager._id.toString(),
          client: {
            cuid: client.cuid,
            role: ROLES.MANAGER,
          },
        },
      } as any;

      await expect(
        leaseService.createLease(client.cuid, leaseData as any, mockContext)
      ).rejects.toThrow();
    });

    it('should create lease with unit for apartment property', async () => {
      const client = await createTestClient();
      const manager = await createTestManagerUser(client.cuid, client._id);
      const tenant = await createTestTenantUser(client.cuid, client._id);

      const property = await createTestProperty(client.cuid, client._id, {
        propertyType: 'apartment',
        maxAllowedUnits: 10,
      });

      await Property.findByIdAndUpdate(property._id, {
        approvalStatus: 'approved',
        owner: { type: 'company_owned' },
        authorization: { isActive: true },
      });

      const unit = await createTestPropertyUnit(client.cuid, property._id, {
        status: 'available',
        unitNumber: '101',
      });

      const leaseData = {
        tenantInfo: {
          uid: tenant.uid,
        },
        property: {
          pid: property.pid,
          puid: unit.puid,
          address: property.address.fullAddress,
        },
        duration: {
          startDate: new Date('2025-01-01'),
          endDate: new Date('2026-01-01'),
        },
        fees: {
          rentAmount: 150000,
          securityDeposit: 300000,
          rentDueDay: 1,
          currency: 'USD',
          acceptedPaymentMethod: 'e-transfer',
        },
        type: LeaseType.FIXED_TERM,
        leaseNumber: `LEASE-TEST-${Date.now()}`,
      };

      const mockContext = {
        currentuser: {
          uid: manager.uid,
          sub: manager._id.toString(),
          client: {
            cuid: client.cuid,
            role: ROLES.MANAGER,
          },
        },
      } as any;

      const result = await leaseService.createLease(client.cuid, leaseData as any, mockContext);

      expect(result.success).toBe(true);
      expect(result.data.property.unitId).toBeDefined();
    });

    it('should set status to pending for staff user', async () => {
      const client = await createTestClient();
      const staff = await createTestUser(client.cuid, { roles: [ROLES.STAFF] });
      await createTestProfile(staff._id, client._id, { type: 'employee' });
      const tenant = await createTestTenantUser(client.cuid, client._id);

      const property = await createTestProperty(client.cuid, client._id, {
        propertyType: 'house',
      });

      await Property.findByIdAndUpdate(property._id, {
        approvalStatus: 'approved',
        owner: { type: 'company_owned' },
        authorization: { isActive: true },
      });

      const leaseData = {
        tenantInfo: {
          uid: tenant.uid,
        },
        property: {
          pid: property.pid,
          address: property.address.fullAddress,
        },
        duration: {
          startDate: new Date('2025-01-01'),
          endDate: new Date('2026-01-01'),
        },
        fees: {
          rentAmount: 150000,
          securityDeposit: 300000,
          rentDueDay: 1,
          currency: 'USD',
          acceptedPaymentMethod: 'e-transfer',
        },
        type: LeaseType.FIXED_TERM,
        leaseNumber: `LEASE-TEST-${Date.now()}`,
      };

      const mockContext = {
        currentuser: {
          uid: staff.uid,
          sub: staff._id.toString(),
          client: {
            cuid: client.cuid,
            role: ROLES.STAFF,
          },
        },
      } as any;

      const result = await leaseService.createLease(client.cuid, leaseData as any, mockContext);

      expect(result.success).toBe(true);
      expect(result.data.approvalStatus).toBe('pending');
      expect(result.data.status).toBe(LeaseStatus.DRAFT); // Staff-created lease stays DRAFT until approved
    });

    it('should reject lease creation with invalid property', async () => {
      const client = await createTestClient();
      const manager = await createTestManagerUser(client.cuid, client._id);
      const tenant = await createTestTenantUser(client.cuid, client._id);

      const leaseData = {
        tenantInfo: {
          uid: tenant.uid,
        },
        property: {
          pid: 'MISSINGPROP1', // Non-existent property
          address: '123 Fake St',
        },
        duration: {
          startDate: new Date('2025-01-01'),
          endDate: new Date('2026-01-01'),
        },
        fees: {
          rentAmount: 150000,
          securityDeposit: 300000,
          rentDueDay: 1,
          currency: 'USD',
          acceptedPaymentMethod: 'e-transfer',
        },
        type: LeaseType.FIXED_TERM,
        leaseNumber: `LEASE-TEST-${Date.now()}`,
      };

      const mockContext = {
        currentuser: {
          uid: manager.uid,
          sub: manager._id.toString(),
          client: {
            cuid: client.cuid,
            role: ROLES.MANAGER,
          },
        },
      } as any;

      await expect(
        leaseService.createLease(client.cuid, leaseData as any, mockContext)
      ).rejects.toThrow();
    });
  });

  describe('updateLease', () => {
    it('should allow manager to update draft lease', async () => {
      const client = await createTestClient();
      const manager = await createTestManagerUser(client.cuid, client._id);
      const tenant = await createTestTenantUser(client.cuid, client._id);

      const property = await createTestProperty(client.cuid, client._id, {
        propertyType: 'house',
      });

      await Property.findByIdAndUpdate(property._id, {
        approvalStatus: 'approved',
        owner: { type: 'company_owned' },
        authorization: { isActive: true },
      });

      const lease = await Lease.create({
        luid: `lease-${Date.now()}`,
        cuid: client.cuid,

        tenantId: tenant._id,
        property: {
          id: property._id,
          address: property.address.fullAddress,
        },
        duration: {
          startDate: new Date('2025-01-01'),
          endDate: new Date('2026-01-01'),
        },
        fees: {
          rentAmount: 150000,
          securityDeposit: 300000,
          rentDueDay: 1,
          currency: 'USD',
          acceptedPaymentMethod: 'e-transfer',
        },
        status: LeaseStatus.DRAFT,
        approvalStatus: 'approved',
        type: LeaseType.FIXED_TERM,
        leaseNumber: `LEASE-${Date.now()}`,
        createdBy: manager._id,
      } as any);

      const updateData = {
        fees: {
          rentAmount: 1750, // Increase rent (MoneyUtils will convert to cents)
          securityDeposit: 3000,
          rentDueDay: 1,
          currency: 'USD',
          acceptedPaymentMethod: 'e-transfer',
        },
      };

      const mockContext = {
        request: {
          params: {
            cuid: client.cuid,
          },
        },
        currentuser: {
          uid: manager.uid,
          sub: manager._id.toString(),
          client: {
            cuid: client.cuid,
            role: ROLES.MANAGER,
          },
        },
      } as any;

      const result = await leaseService.updateLease(mockContext, lease.luid, updateData as any);

      expect(result.success).toBe(true);
      expect(result.data.lease.fees.rentAmount).toBe(175000);

      // Verify in database
      const updatedLease = await Lease.findOne({ luid: lease.luid });
      expect(updatedLease?.fees.rentAmount).toBe(175000);
    });

    it('should convert pet fees from major units to cents on update', async () => {
      const client = await createTestClient();
      const manager = await createTestManagerUser(client.cuid, client._id);
      const tenant = await createTestTenantUser(client.cuid, client._id);
      const property = await createTestProperty(client.cuid, client._id, {
        propertyType: 'house',
      });

      const lease = await Lease.create({
        luid: `lease-pet-${Date.now()}`,
        cuid: client.cuid,
        tenantId: tenant._id,
        property: { id: property._id, address: property.address.fullAddress },
        duration: { startDate: new Date('2025-01-01'), endDate: new Date('2026-01-01') },
        fees: {
          rentAmount: 150000,
          securityDeposit: 300000,
          rentDueDay: 1,
          currency: 'USD',
          acceptedPaymentMethod: 'e-transfer',
        },
        status: LeaseStatus.DRAFT,
        approvalStatus: 'approved',
        type: LeaseType.FIXED_TERM,
        leaseNumber: `LEASE-PET-${Date.now()}`,
        createdBy: manager._id,
      } as any);

      const mockContext = {
        request: { params: { cuid: client.cuid } },
        currentuser: {
          uid: manager.uid,
          sub: manager._id.toString(),
          client: { cuid: client.cuid, role: ROLES.MANAGER },
        },
      } as any;

      await leaseService.updateLease(mockContext, lease.luid, {
        petPolicy: { allowed: true, maxPets: 1, deposit: 250, monthlyFee: 35.5 },
      } as any);

      const updatedLease = await Lease.findOne({ luid: lease.luid });
      expect(updatedLease?.petPolicy?.deposit).toBe(25000);
      expect(updatedLease?.petPolicy?.monthlyFee).toBe(3550);
    });

    describe('lifecycle-managed fields', () => {
      const setupDraftLease = async () => {
        const client = await createTestClient();
        const admin = await createTestAdminUser(client.cuid, client._id);
        const tenant = await createTestTenantUser(client.cuid, client._id);
        const property = await createTestProperty(client.cuid, client._id, {
          propertyType: 'house',
        });

        const lease = await Lease.create({
          luid: `lease-lifecycle-${Date.now()}`,
          cuid: client.cuid,
          tenantId: tenant._id,
          property: { id: property._id, address: property.address.fullAddress },
          duration: { startDate: new Date('2025-01-01'), endDate: new Date('2026-01-01') },
          fees: {
            rentAmount: 150000,
            securityDeposit: 300000,
            rentDueDay: 1,
            currency: 'USD',
            acceptedPaymentMethod: 'e-transfer',
          },
          status: LeaseStatus.DRAFT,
          approvalStatus: 'approved',
          type: LeaseType.FIXED_TERM,
          leaseNumber: `LEASE-LC-${Date.now()}`,
          createdBy: admin._id,
        } as any);

        const adminContext = {
          request: { params: { cuid: client.cuid } },
          currentuser: {
            uid: admin.uid,
            sub: admin._id.toString(),
            client: { cuid: client.cuid, role: ROLES.ADMIN },
          },
        } as any;

        return { lease, adminContext };
      };

      it('should not let an admin move a draft lease to active through the generic update', async () => {
        const { lease, adminContext } = await setupDraftLease();

        await expect(
          leaseService.updateLease(adminContext, lease.luid, { status: LeaseStatus.ACTIVE } as any)
        ).rejects.toThrow(ValidationRequestError);

        const unchangedLease = await Lease.findOne({ luid: lease.luid });
        expect(unchangedLease?.status).toBe(LeaseStatus.DRAFT);
      });

      it.each([
        ['eSignature', { status: 'signed', envelopeId: 'forged-envelope' }],
        ['signedDate', new Date()],
        ['approvalStatus', 'rejected'],
        ['signatures', [{ signatureMethod: 'manual', signedAt: new Date() }]],
      ])('should reject %s on the generic update', async (field, value) => {
        const { lease, adminContext } = await setupDraftLease();

        await expect(
          leaseService.updateLease(adminContext, lease.luid, { [field]: value } as any)
        ).rejects.toThrow(ValidationRequestError);

        const unchangedLease = (await Lease.findOne({ luid: lease.luid }).lean()) as any;
        expect(unchangedLease.status).toBe(LeaseStatus.DRAFT);
        expect(unchangedLease.approvalStatus).toBe('approved');
        expect(unchangedLease.signedDate).toBeUndefined();
        expect(unchangedLease.eSignature?.status).not.toBe('signed');
      });
    });

    it('should block updates to immutable fields on active lease', async () => {
      const client = await createTestClient();
      const manager = await createTestManagerUser(client.cuid, client._id);
      const tenant = await createTestTenantUser(client.cuid, client._id);

      const property = await createTestProperty(client.cuid, client._id, {
        propertyType: 'house',
      });

      const lease = await Lease.create({
        luid: `lease-${Date.now()}`,
        cuid: client.cuid,

        tenantId: tenant._id,
        property: {
          id: property._id,
          address: property.address.fullAddress,
        },
        duration: {
          startDate: new Date('2025-01-01'),
          endDate: new Date('2026-01-01'),
        },
        fees: {
          rentAmount: 150000,
          securityDeposit: 300000,
          rentDueDay: 1,
          currency: 'USD',
          acceptedPaymentMethod: 'e-transfer',
        },
        status: LeaseStatus.ACTIVE,
        approvalStatus: 'approved',
        type: LeaseType.FIXED_TERM,
        leaseNumber: `LEASE-${Date.now()}`,
        createdBy: manager._id,
        signedDate: new Date(),
        signingMethod: 'electronic',
        eSignature: {
          status: ILeaseESignatureStatusEnum.SIGNED,
          provider: 'boldsign',
        },
        signatures: [
          {
            userId: tenant._id,
            signedAt: new Date(),
            role: 'tenant',
            signatureMethod: 'electronic',
          },
        ],
        leaseDocuments: [
          {
            url: 'https://test.com/lease.pdf',
            key: 's3-key-test',
            filename: 'lease.pdf',
            documentType: 'lease_agreement',
            uploadedAt: new Date(),
            uploadedBy: manager._id,
          },
        ],
      });

      const updateData = {
        tenantInfo: {
          id: new Types.ObjectId().toString(), // Try to change immutable tenantInfo
        },
      };

      const mockContext = {
        request: {
          params: {
            cuid: client.cuid,
          },
        },
        currentuser: {
          uid: manager.uid,
          sub: manager._id.toString(),
          client: {
            cuid: client.cuid,
            role: ROLES.MANAGER,
          },
        },
      } as any;

      await expect(
        leaseService.updateLease(mockContext, lease.luid, updateData as any)
      ).rejects.toThrow();
    });

    it('should allow updates to mutable fields on active lease', async () => {
      const client = await createTestClient();
      const manager = await createTestManagerUser(client.cuid, client._id);
      const tenant = await createTestTenantUser(client.cuid, client._id);

      const property = await createTestProperty(client.cuid, client._id, {
        propertyType: 'house',
      });

      const lease = await Lease.create({
        luid: `lease-${Date.now()}`,
        cuid: client.cuid,

        tenantId: tenant._id,
        property: {
          id: property._id,
          address: property.address.fullAddress,
        },
        duration: {
          startDate: new Date('2025-01-01'),
          endDate: new Date('2026-01-01'),
        },
        fees: {
          rentAmount: 150000,
          securityDeposit: 300000,
          rentDueDay: 1,
          currency: 'USD',
          acceptedPaymentMethod: 'e-transfer',
        },
        status: LeaseStatus.ACTIVE,
        approvalStatus: 'approved',
        type: LeaseType.FIXED_TERM,
        leaseNumber: `LEASE-${Date.now()}`,
        createdBy: manager._id,
        petPolicy: {
          allowed: false,
        },
        signedDate: new Date(),
        signingMethod: 'electronic',
        eSignature: {
          status: ILeaseESignatureStatusEnum.SIGNED,
          provider: 'boldsign',
        },
        signatures: [
          {
            userId: tenant._id,
            signedAt: new Date(),
            role: 'tenant',
            signatureMethod: 'electronic',
          },
        ],
        leaseDocuments: [
          {
            url: 'https://test.com/lease.pdf',
            key: 's3-key-test',
            filename: 'lease.pdf',
            documentType: 'lease_agreement',
            uploadedAt: new Date(),
            uploadedBy: manager._id,
          },
        ],
      });

      const updateData = {
        petPolicy: {
          allowed: true,
          maxPets: 2,
        },
      };

      const mockContext = {
        request: {
          params: {
            cuid: client.cuid,
          },
        },
        currentuser: {
          uid: manager.uid,
          sub: manager._id.toString(),
          client: {
            cuid: client.cuid,
            role: ROLES.MANAGER,
          },
        },
      } as any;

      const result = await leaseService.updateLease(mockContext, lease.luid, updateData as any);

      expect(result.success).toBe(true);
      expect(result.data.lease.petPolicy.allowed).toBe(true);
      expect(result.data.lease.petPolicy.maxPets).toBe(2);
    });

    it('should enqueue the admin-update email to the tenant on active lease update', async () => {
      const client = await createTestClient();
      const manager = await createTestManagerUser(client.cuid, client._id);
      const tenant = await createTestTenantUser(client.cuid, client._id);

      const property = await createTestProperty(client.cuid, client._id, {
        propertyType: 'house',
      });

      // Create an active lease WITHOUT tenantInfo.email
      const lease = await Lease.create({
        luid: `lease-noemail-${Date.now()}`,
        cuid: client.cuid,
        tenantId: tenant._id,
        property: {
          id: property._id,
          address: property.address.fullAddress,
        },
        duration: {
          startDate: new Date('2025-01-01'),
          endDate: new Date('2026-01-01'),
        },
        fees: {
          rentAmount: 150000,
          securityDeposit: 300000,
          rentDueDay: 1,
          currency: 'USD',
          acceptedPaymentMethod: 'e-transfer',
        },
        status: LeaseStatus.ACTIVE,
        approvalStatus: 'approved',
        type: LeaseType.FIXED_TERM,
        leaseNumber: `LEASE-NOEMAIL-${Date.now()}`,
        createdBy: manager._id,
        tenantInfo: {
          fullname: 'No Email Tenant',
          // email intentionally omitted
        },
        petPolicy: { allowed: false },
        signedDate: new Date(),
        signingMethod: 'electronic',
        eSignature: {
          status: ILeaseESignatureStatusEnum.SIGNED,
          provider: 'boldsign',
        },
        signatures: [
          {
            userId: tenant._id,
            signedAt: new Date(),
            role: 'tenant',
            signatureMethod: 'electronic',
          },
        ],
        leaseDocuments: [
          {
            url: 'https://test.com/lease.pdf',
            key: 's3-key-test',
            filename: 'lease.pdf',
            documentType: 'lease_agreement',
            uploadedAt: new Date(),
            uploadedBy: manager._id,
          },
        ],
      });

      mockEmailQueue.addJobToQueue.mockClear();

      const mockContext = {
        request: { params: { cuid: client.cuid } },
        currentuser: {
          uid: manager.uid,
          sub: manager._id.toString(),
          fullname: 'Manager User',
          client: { cuid: client.cuid, role: ROLES.MANAGER },
        },
      } as any;

      const result = await leaseService.updateLease(mockContext, lease.luid, {
        petPolicy: { allowed: true, maxPets: 1 },
      } as any);

      expect(result.success).toBe(true);
      // Tenant email is resolved from the tenant's profile/user, not the tenantInfo virtual
      expect(mockEmailQueue.addJobToQueue).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          subject: 'Your Lease Has Been Updated',
          to: tenant.email,
        })
      );
    });

    it('should resolve the tenant email from Profile even though the tenantInfo virtual is not populated', async () => {
      // tenantInfo is a Mongoose virtual that leaseDAO.findFirst does not populate,
      // so updateLease resolves the tenant email via profileDAO instead.
      const client = await createTestClient();
      const manager = await createTestManagerUser(client.cuid, client._id);
      const tenant = await createTestTenantUser(client.cuid, client._id);

      const property = await createTestProperty(client.cuid, client._id, {
        propertyType: 'house',
      });

      const lease = await Lease.create({
        luid: `lease-profile-${Date.now()}`,
        cuid: client.cuid,
        tenantId: tenant._id,
        property: {
          id: property._id,
          address: property.address.fullAddress,
        },
        duration: {
          startDate: new Date('2025-01-01'),
          endDate: new Date('2026-01-01'),
        },
        fees: {
          rentAmount: 150000,
          securityDeposit: 300000,
          rentDueDay: 1,
          currency: 'USD',
          acceptedPaymentMethod: 'e-transfer',
        },
        status: LeaseStatus.ACTIVE,
        approvalStatus: 'approved',
        type: LeaseType.FIXED_TERM,
        leaseNumber: `LEASE-PROFILE-${Date.now()}`,
        createdBy: manager._id,
        petPolicy: { allowed: false },
        signedDate: new Date(),
        signingMethod: 'electronic',
        eSignature: {
          status: ILeaseESignatureStatusEnum.SIGNED,
          provider: 'boldsign',
        },
        signatures: [
          {
            userId: tenant._id,
            signedAt: new Date(),
            role: 'tenant',
            signatureMethod: 'electronic',
          },
        ],
        leaseDocuments: [
          {
            url: 'https://test.com/lease.pdf',
            key: 's3-key-test',
            filename: 'lease.pdf',
            documentType: 'lease_agreement',
            uploadedAt: new Date(),
            uploadedBy: manager._id,
          },
        ],
      });

      mockEmailQueue.addJobToQueue.mockClear();

      const mockContext = {
        request: { params: { cuid: client.cuid } },
        currentuser: {
          uid: manager.uid,
          sub: manager._id.toString(),
          fullname: 'Manager User',
          client: { cuid: client.cuid, role: ROLES.MANAGER },
        },
      } as any;

      const result = await leaseService.updateLease(mockContext, lease.luid, {
        petPolicy: { allowed: true, maxPets: 3 },
      } as any);

      expect(result.success).toBe(true);
      // lease.tenantInfo is not populated by findFirst — the service looks the email up via profileDAO
      expect(mockEmailQueue.addJobToQueue).toHaveBeenCalledTimes(1);
      expect(mockEmailQueue.addJobToQueue).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ to: tenant.email })
      );
    });
  });

  describe('deleteLease', () => {
    it('should allow deletion of draft lease', async () => {
      const client = await createTestClient();
      const manager = await createTestManagerUser(client.cuid, client._id);
      const tenant = await createTestTenantUser(client.cuid, client._id);

      const property = await createTestProperty(client.cuid, client._id);

      const lease = await Lease.create({
        luid: `lease-${Date.now()}`,
        cuid: client.cuid,

        tenantId: tenant._id,
        property: {
          id: property._id,
          address: property.address.fullAddress,
        },
        duration: {
          startDate: new Date('2025-01-01'),
          endDate: new Date('2026-01-01'),
        },
        fees: {
          rentAmount: 150000,
          securityDeposit: 300000,
          rentDueDay: 1,
          currency: 'USD',
          acceptedPaymentMethod: 'e-transfer',
        },
        status: LeaseStatus.DRAFT,
        approvalStatus: 'draft',
        type: LeaseType.FIXED_TERM,
        leaseNumber: `LEASE-${Date.now()}`,
        createdBy: manager._id,
      });

      const result = await leaseService.deleteLease(
        client.cuid,
        lease.luid,
        manager._id.toString()
      );

      expect(result.success).toBe(true);

      // Verify soft delete
      const deletedLease = await Lease.findOne({ luid: lease.luid });
      expect(deletedLease?.deletedAt).toBeDefined();
    });

    it('should block deletion of a draft lease with an unsettled payment', async () => {
      const client = await createTestClient();
      const manager = await createTestManagerUser(client.cuid, client._id);
      const tenant = await createTestTenantUser(client.cuid, client._id);
      const property = await createTestProperty(client.cuid, client._id);

      const lease = await Lease.create({
        luid: `lease-${Date.now()}`,
        cuid: client.cuid,
        tenantId: tenant._id,
        property: { id: property._id, address: property.address.fullAddress },
        duration: { startDate: new Date('2025-01-01'), endDate: new Date('2026-01-01') },
        fees: {
          rentAmount: 150000,
          securityDeposit: 300000,
          rentDueDay: 1,
          currency: 'USD',
          acceptedPaymentMethod: 'e-transfer',
        },
        status: LeaseStatus.DRAFT,
        approvalStatus: 'draft',
        type: LeaseType.FIXED_TERM,
        leaseNumber: `LEASE-${Date.now()}`,
        createdBy: manager._id,
      });
      await Payment.create({
        cuid: client.cuid,
        lease: lease._id,
        tenant: tenant._id,
        paymentType: PaymentRecordType.RENT,
        paymentMethod: PaymentMethod.ONLINE,
        status: PaymentRecordStatus.PENDING,
        baseAmount: 150000,
        currency: 'USD',
        dueDate: new Date(),
        isManualEntry: false,
      });

      await expect(
        leaseService.deleteLease(client.cuid, lease.luid, manager._id.toString())
      ).rejects.toMatchObject({
        errorInfo: { openCases: ['1 unsettled payment(s) or refund(s)'] },
      });
      const stillThere = await Lease.findOne({ luid: lease.luid });
      expect(stillThere?.deletedAt).toBeFalsy();
    });

    // Raw inserts: findOpenCasesForLease only reads the fields it filters on
    it.each([
      [
        'an unfinished inspection',
        '1 inspection(s) not yet finished',
        (lease: any) =>
          Inspection.collection.insertOne({
            cuid: lease.cuid,
            leaseId: lease._id,
            status: InspectionStatus.SCHEDULED,
            deletedAt: null,
          }),
      ],
      [
        "an open service request on the tenant's unit",
        '1 open service request(s)',
        (lease: any) =>
          MaintenanceRequest.collection.insertOne({
            cuid: lease.cuid,
            tenantId: lease.tenantId,
            propertyId: lease.property.id,
            status: MaintenanceRequestStatus.IN_PROGRESS,
            deletedAt: null,
          }),
      ],
      [
        'a facility wallet credit',
        'a facility wallet balance (owing or credit) to settle',
        (lease: any) =>
          FacilityLedgerEntry.collection.insertOne({
            cuid: lease.cuid,
            accountId: lease.luid,
            amountInCents: -2500,
            deletedAt: null,
          }),
      ],
      [
        'a renewal in progress',
        'a renewal in progress',
        (lease: any) =>
          Lease.collection.insertOne({
            cuid: lease.cuid,
            luid: `renewal-${Date.now()}`,
            previousLeaseId: lease._id,
            status: LeaseStatus.DRAFT_RENEWAL,
            deletedAt: null,
          }),
      ],
    ])('should block deletion of a draft lease with %s', async (_label, openCase, addOpenItem) => {
      const client = await createTestClient();
      const manager = await createTestManagerUser(client.cuid, client._id);
      const tenant = await createTestTenantUser(client.cuid, client._id);
      const property = await createTestProperty(client.cuid, client._id);

      const lease = await Lease.create({
        luid: `lease-${Date.now()}`,
        cuid: client.cuid,
        tenantId: tenant._id,
        property: { id: property._id, address: property.address.fullAddress },
        duration: { startDate: new Date('2025-01-01'), endDate: new Date('2026-01-01') },
        fees: {
          rentAmount: 150000,
          securityDeposit: 300000,
          rentDueDay: 1,
          currency: 'USD',
          acceptedPaymentMethod: 'e-transfer',
        },
        status: LeaseStatus.DRAFT,
        approvalStatus: 'draft',
        type: LeaseType.FIXED_TERM,
        leaseNumber: `LEASE-${Date.now()}`,
        createdBy: manager._id,
      });
      await addOpenItem(lease);

      await expect(
        leaseService.deleteLease(client.cuid, lease.luid, manager._id.toString())
      ).rejects.toMatchObject({ errorInfo: { openCases: [openCase] } });
      const stillThere = await Lease.findOne({ luid: lease.luid });
      expect(stillThere?.deletedAt).toBeFalsy();
    });

    it('should block deletion of active lease', async () => {
      const client = await createTestClient();
      const manager = await createTestManagerUser(client.cuid, client._id);
      const tenant = await createTestTenantUser(client.cuid, client._id);

      const property = await createTestProperty(client.cuid, client._id);

      const lease = await Lease.create({
        luid: `lease-${Date.now()}`,
        cuid: client.cuid,

        tenantId: tenant._id,
        property: {
          id: property._id,
          address: property.address.fullAddress,
        },
        duration: {
          startDate: new Date('2025-01-01'),
          endDate: new Date('2026-01-01'),
        },
        fees: {
          rentAmount: 150000,
          securityDeposit: 300000,
          rentDueDay: 1,
          currency: 'USD',
          acceptedPaymentMethod: 'e-transfer',
        },
        status: LeaseStatus.ACTIVE,
        approvalStatus: 'approved',
        type: LeaseType.FIXED_TERM,
        leaseNumber: `LEASE-${Date.now()}`,
        createdBy: manager._id,
        signedDate: new Date(),
        signingMethod: 'electronic',
        eSignature: {
          status: ILeaseESignatureStatusEnum.SIGNED,
          provider: 'boldsign',
        },
        signatures: [
          {
            userId: tenant._id,
            signedAt: new Date(),
            role: 'tenant',
            signatureMethod: 'electronic',
          },
        ],
        leaseDocuments: [
          {
            url: 'https://test.com/lease.pdf',
            key: 's3-key-test',
            filename: 'lease.pdf',
            documentType: 'lease_agreement',
            uploadedAt: new Date(),
            uploadedBy: manager._id,
          },
        ],
      });

      await expect(
        leaseService.deleteLease(client.cuid, lease.luid, manager._id.toString())
      ).rejects.toThrow();
    });
  });

  describe('approveLease', () => {
    it('should approve pending lease', async () => {
      const client = await createTestClient();
      const admin = await createTestAdminUser(client.cuid, client._id);
      const staff = await createTestUser(client.cuid, { roles: [ROLES.STAFF] });
      await createTestProfile(staff._id, client._id, { type: 'employee' });
      const tenant = await createTestTenantUser(client.cuid, client._id);

      const property = await createTestProperty(client.cuid, client._id);

      const lease = await Lease.create({
        luid: `lease-${Date.now()}`,
        cuid: client.cuid,

        tenantId: tenant._id,
        property: {
          id: property._id,
          address: property.address.fullAddress,
        },
        duration: {
          startDate: new Date('2025-01-01'),
          endDate: new Date('2026-01-01'),
        },
        fees: {
          rentAmount: 150000,
          securityDeposit: 300000,
          rentDueDay: 1,
          currency: 'USD',
          acceptedPaymentMethod: 'e-transfer',
        },
        status: LeaseStatus.DRAFT,
        approvalStatus: 'pending',
        type: LeaseType.FIXED_TERM,
        leaseNumber: `LEASE-${Date.now()}`,
        createdBy: staff._id,
      });

      const mockContext = {
        currentuser: {
          uid: admin.uid,
          sub: admin._id.toString(),
          fullname: 'Admin User',
          client: {
            cuid: client.cuid,
            role: ROLES.ADMIN,
          },
        },
      } as any;

      const result = await leaseService.approveLease(
        client.cuid,
        lease.luid,
        mockContext.currentuser
      );

      expect(result.success).toBe(true);
      expect(result.data.approvalStatus).toBe('approved');
      expect(result.data.status).toBe(LeaseStatus.READY_FOR_SIGNATURE); // DRAFT → READY_FOR_SIGNATURE on approval

      // Verify in database
      const approvedLease = await Lease.findOne({ luid: lease.luid });
      expect(approvedLease?.approvalStatus).toBe('approved');
      expect(approvedLease?.status).toBe(LeaseStatus.READY_FOR_SIGNATURE);
    });

    it('should reject approval by non-admin', async () => {
      const client = await createTestClient();
      const staff = await createTestUser(client.cuid, { roles: [ROLES.STAFF] });
      await createTestProfile(staff._id, client._id, { type: 'employee' });
      const tenant = await createTestTenantUser(client.cuid, client._id);

      const property = await createTestProperty(client.cuid, client._id);

      const lease = await Lease.create({
        luid: `lease-${Date.now()}`,
        cuid: client.cuid,

        tenantId: tenant._id,
        property: {
          id: property._id,
          address: property.address.fullAddress,
        },
        duration: {
          startDate: new Date('2025-01-01'),
          endDate: new Date('2026-01-01'),
        },
        fees: {
          rentAmount: 150000,
          securityDeposit: 300000,
          rentDueDay: 1,
          currency: 'USD',
          acceptedPaymentMethod: 'e-transfer',
        },
        status: LeaseStatus.DRAFT,
        approvalStatus: 'pending',
        type: LeaseType.FIXED_TERM,
        leaseNumber: `LEASE-${Date.now()}`,
        createdBy: staff._id,
      });

      const mockContext = {
        currentuser: {
          uid: staff.uid,
          sub: staff._id.toString(),
          client: {
            cuid: client.cuid,
            role: ROLES.STAFF,
          },
        },
      } as any;

      await expect(
        leaseService.approveLease(client.cuid, lease.luid, mockContext.currentuser)
      ).rejects.toThrow();
    });
  });

  describe('rejectLease', () => {
    it('should reject pending lease with reason', async () => {
      const client = await createTestClient();
      const admin = await createTestAdminUser(client.cuid, client._id);
      const staff = await createTestUser(client.cuid, { roles: [ROLES.STAFF] });
      await createTestProfile(staff._id, client._id, { type: 'employee' });
      const tenant = await createTestTenantUser(client.cuid, client._id);

      const property = await createTestProperty(client.cuid, client._id);

      const lease = await Lease.create({
        luid: `lease-${Date.now()}`,
        cuid: client.cuid,

        tenantId: tenant._id,
        property: {
          id: property._id,
          address: property.address.fullAddress,
        },
        duration: {
          startDate: new Date('2025-01-01'),
          endDate: new Date('2026-01-01'),
        },
        fees: {
          rentAmount: 150000,
          securityDeposit: 300000,
          rentDueDay: 1,
          currency: 'USD',
          acceptedPaymentMethod: 'e-transfer',
        },
        status: LeaseStatus.DRAFT,
        approvalStatus: 'pending',
        type: LeaseType.FIXED_TERM,
        leaseNumber: `LEASE-${Date.now()}`,
        createdBy: staff._id,
      });

      const mockContext = {
        currentuser: {
          uid: admin.uid,
          sub: admin._id.toString(),
          client: {
            cuid: client.cuid,
            role: ROLES.ADMIN,
          },
        },
      } as any;

      const rejectionReason = 'Invalid rental terms';
      const result = await leaseService.rejectLease(
        client.cuid,
        lease.luid,
        mockContext.currentuser,
        rejectionReason
      );

      expect(result.success).toBe(true);
      expect(result.data.approvalStatus).toBe('rejected');

      // Verify in database
      const rejectedLease = await Lease.findOne({ luid: lease.luid });
      expect(rejectedLease?.approvalStatus).toBe('rejected');
    });
  });

  describe('terminateLease', () => {
    it('should terminate active lease', async () => {
      const client = await createTestClient();
      const manager = await createTestManagerUser(client.cuid, client._id);
      const tenant = await createTestTenantUser(client.cuid, client._id);

      const property = await createTestProperty(client.cuid, client._id);

      const lease = await Lease.create({
        luid: `lease-${Date.now()}`,
        cuid: client.cuid,

        tenantId: tenant._id,
        property: {
          id: property._id,
          address: property.address.fullAddress,
        },
        // Relative to today: termination rules reject past dates and dates after the lease ends
        duration: {
          startDate: daysFromToday(-365),
          endDate: daysFromToday(365),
        },
        fees: {
          rentAmount: 150000,
          securityDeposit: 300000,
          rentDueDay: 1,
          currency: 'USD',
          acceptedPaymentMethod: 'e-transfer',
        },
        status: LeaseStatus.ACTIVE,
        approvalStatus: 'approved',
        type: LeaseType.FIXED_TERM,
        leaseNumber: `LEASE-${Date.now()}`,
        createdBy: manager._id,
        signedDate: new Date(),
        signingMethod: 'electronic',
        eSignature: {
          status: ILeaseESignatureStatusEnum.SIGNED,
          provider: 'boldsign',
        },
        signatures: [
          {
            userId: tenant._id,
            signedAt: new Date(),
            role: 'tenant',
            signatureMethod: 'electronic',
          },
        ],
        leaseDocuments: [
          {
            url: 'https://test.com/lease.pdf',
            key: 's3-key-test',
            filename: 'lease.pdf',
            documentType: 'lease_agreement',
            uploadedAt: new Date(),
            uploadedBy: manager._id,
          },
        ],
      });

      const mockContext = {
        currentuser: {
          uid: manager.uid,
          sub: manager._id.toString(),
          client: {
            cuid: client.cuid,
            role: ROLES.MANAGER,
          },
        },
      } as any;

      const terminationData = {
        terminationDate: daysFromToday(30), // Future mid-lease termination
        terminationReason: 'Both parties agreed to end the lease',
        reasonCode: 'mutual_agreement', // Reason that allows immediate termination
      };

      const result = await leaseService.terminateLease(
        client.cuid,
        lease.luid,
        terminationData as any,
        mockContext
      );

      expect(result.success).toBe(true);
      expect(result.data.status).toBe(LeaseStatus.TERMINATED);

      // Verify in database
      const terminatedLease = await Lease.findOne({ luid: lease.luid });
      expect(terminatedLease?.status).toBe(LeaseStatus.TERMINATED);
    });
  });

  describe('self-tenant edit guard (preventTenantConflict)', () => {
    const buildLease = async (
      client: any,
      manager: any,
      tenantId: Types.ObjectId,
      status = LeaseStatus.DRAFT
    ) => {
      const property = await createTestProperty(client.cuid, client._id, {
        propertyType: 'house',
      });
      await Property.findByIdAndUpdate(property._id, {
        approvalStatus: 'approved',
        owner: { type: 'company_owned' },
        authorization: { isActive: true },
      });

      return Lease.create({
        luid: `lease-guard-${Date.now()}-${Math.random()}`,
        cuid: client.cuid,

        tenantId,
        property: {
          id: property._id,
          address: property.address.fullAddress,
        },
        duration: {
          startDate: new Date('2025-01-01'),
          endDate: new Date('2026-12-31'),
        },
        fees: {
          rentAmount: 150000,
          securityDeposit: 300000,
          rentDueDay: 1,
          currency: 'USD',
          acceptedPaymentMethod: 'e-transfer',
        },
        status,
        approvalStatus: 'approved',
        type: LeaseType.FIXED_TERM,
        leaseNumber: `LEASE-GUARD-${Date.now()}`,
        createdBy: manager._id,
      });
    };

    it('updateLease — blocks a dual-role (staff+tenant) user from editing their own lease', async () => {
      const client = await createTestClient();
      const dualRoleUser = await createTestTenantUser(client.cuid, client._id);

      const lease = await buildLease(client, dualRoleUser, dualRoleUser._id);

      const mockContext = {
        request: { params: { cuid: client.cuid } },
        currentuser: {
          uid: dualRoleUser.uid,
          sub: dualRoleUser._id.toString(), // same as tenantId
          client: { cuid: client.cuid, role: ROLES.STAFF },
        },
      } as any;

      await expect(
        leaseService.updateLease(mockContext, lease.luid, { fees: { rentAmount: 2000 } } as any)
      ).rejects.toThrow();
    });

    it('updateLease — allows a staff user to edit a lease where they are NOT the tenant', async () => {
      const client = await createTestClient();
      const staffUser = await createTestManagerUser(client.cuid, client._id);
      const tenant = await createTestTenantUser(client.cuid, client._id);

      const lease = await buildLease(client, staffUser, tenant._id);

      const mockContext = {
        request: { params: { cuid: client.cuid } },
        currentuser: {
          uid: staffUser.uid,
          sub: staffUser._id.toString(), // different from tenantId
          client: { cuid: client.cuid, role: ROLES.MANAGER },
        },
      } as any;

      const result = await leaseService.updateLease(mockContext, lease.luid, {
        fees: {
          rentAmount: 2000,
          securityDeposit: 4000,
          rentDueDay: 1,
          currency: 'USD',
          acceptedPaymentMethod: 'e-transfer',
        },
      } as any);
      expect(result.success).toBe(true);
    });

    it('deleteLease — blocks a dual-role user from deleting their own lease', async () => {
      const client = await createTestClient();
      const dualRoleUser = await createTestTenantUser(client.cuid, client._id);

      const lease = await buildLease(client, dualRoleUser, dualRoleUser._id, LeaseStatus.DRAFT);

      const mockContext = {
        currentuser: {
          uid: dualRoleUser.uid,
          sub: dualRoleUser._id.toString(),
          client: { cuid: client.cuid, role: ROLES.STAFF },
        },
      } as any;

      await expect(
        leaseService.deleteLease(client.cuid, lease.luid, mockContext)
      ).rejects.toThrow();
    });

    it('terminateLease — blocks a dual-role user from terminating their own active lease', async () => {
      const client = await createTestClient();
      const dualRoleUser = await createTestTenantUser(client.cuid, client._id);

      const property = await createTestProperty(client.cuid, client._id, { propertyType: 'house' });
      await Property.findByIdAndUpdate(property._id, {
        approvalStatus: 'approved',
        owner: { type: 'company_owned' },
        authorization: { isActive: true },
      });

      const lease = await Lease.create({
        luid: `lease-terminate-guard-${Date.now()}`,
        cuid: client.cuid,

        tenantId: dualRoleUser._id,
        property: { id: property._id, address: property.address.fullAddress },
        duration: { startDate: new Date('2025-01-01'), endDate: new Date('2026-12-31') },
        fees: {
          rentAmount: 150000,
          securityDeposit: 300000,
          rentDueDay: 1,
          currency: 'USD',
          acceptedPaymentMethod: 'e-transfer',
        },
        status: LeaseStatus.ACTIVE,
        approvalStatus: 'approved',
        type: LeaseType.FIXED_TERM,
        leaseNumber: `LEASE-TERM-GUARD-${Date.now()}`,
        createdBy: dualRoleUser._id,
        signedDate: new Date(),
        signingMethod: 'electronic',
        eSignature: { status: ILeaseESignatureStatusEnum.SIGNED, provider: 'boldsign' },
        signatures: [
          {
            userId: dualRoleUser._id,
            signedAt: new Date(),
            role: 'tenant',
            signatureMethod: 'electronic',
          },
        ],
        leaseDocuments: [
          {
            url: 'https://test.com/lease.pdf',
            key: 's3-key',
            filename: 'lease.pdf',
            documentType: 'lease_agreement',
            uploadedAt: new Date(),
            uploadedBy: dualRoleUser._id,
          },
        ],
      });

      const mockContext = {
        currentuser: {
          uid: dualRoleUser.uid,
          sub: dualRoleUser._id.toString(),
          client: { cuid: client.cuid, role: ROLES.STAFF },
        },
      } as any;

      await expect(
        leaseService.terminateLease(
          client.cuid,
          lease.luid,
          {
            terminationDate: new Date('2026-06-01'),
            terminationReason: 'Test',
          } as any,
          mockContext
        )
      ).rejects.toThrow();
    });
  });
});

describe('LeaseService Integration Tests - Read Operations', () => {
  let leaseService: LeaseService;
  let seededData: SeededTestData;
  let testLease: any;
  let testClient: any;
  let testManager: any;
  let testTenant: any;
  let testProperty: any;

  beforeAll(async () => {
    setupAllExternalMocks();
    const services = setupServices();
    leaseService = services.leaseService;
    seededData = await seedTestData();

    // Create test data for read operations
    testClient = seededData.clients.client1;
    testManager = seededData.users.admin1;
    testTenant = await createTestTenantUser(testClient.cuid, testClient._id);

    testProperty = await createTestProperty(testClient.cuid, testClient._id, {
      propertyType: 'house',
    });

    await Property.findByIdAndUpdate(testProperty._id, {
      approvalStatus: 'approved',
      owner: { type: 'company_owned' },
      authorization: { isActive: true },
    });

    testLease = await Lease.create({
      luid: `lease-read-${Date.now()}`,
      cuid: testClient.cuid,

      tenantId: testTenant._id,
      property: {
        id: testProperty._id,
        address: testProperty.address.fullAddress,
      },
      duration: {
        startDate: new Date('2025-01-01'),
        endDate: new Date('2026-01-01'),
      },
      fees: {
        rentAmount: 150000,
        securityDeposit: 300000,
        rentDueDay: 1,
        currency: 'USD',
        acceptedPaymentMethod: 'e-transfer',
      },
      status: LeaseStatus.ACTIVE,
      approvalStatus: 'approved',
      type: LeaseType.FIXED_TERM,
      leaseNumber: `LEASE-READ-${Date.now()}`,
      createdBy: testManager._id,
      signedDate: new Date(),
      signingMethod: 'electronic',
      eSignature: {
        status: ILeaseESignatureStatusEnum.SIGNED,
        provider: 'boldsign',
      },
      signatures: [
        {
          userId: testTenant._id,
          signedAt: new Date(),
          role: 'tenant',
          signatureMethod: 'electronic',
        },
      ],
      leaseDocuments: [
        {
          url: 'https://test.com/lease.pdf',
          key: 's3-key-test',
          filename: 'lease.pdf',
          documentType: 'lease_agreement',
          uploadedAt: new Date(),
          uploadedBy: testManager._id,
        },
      ],
    });
  });
  describe('getLeaseById', () => {
    it('should retrieve lease by luid', async () => {
      const mockContext = {
        request: {
          params: {
            cuid: testClient.cuid,
          },
        },
        currentuser: {
          uid: testManager.uid,
          sub: testManager._id.toString(),
          client: {
            cuid: testClient.cuid,
            role: ROLES.ADMIN,
          },
        },
      } as any;

      const result = await leaseService.getLeaseById(mockContext, testLease.luid);

      expect(result.success).toBe(true);
      expect(result.data).toBeDefined();
      expect(result.data.lease).toBeDefined();
      expect(result.data.lease.luid).toBe(testLease.luid);
      expect(result.data.lease.status).toBe(LeaseStatus.ACTIVE);
    });

    it('should return presigned URLs for lease documents', async () => {
      const mockContext = {
        request: { params: { cuid: testClient.cuid } },
        currentuser: {
          uid: testManager.uid,
          sub: testManager._id.toString(),
          client: { cuid: testClient.cuid, role: ROLES.ADMIN },
        },
      } as any;

      const result = await leaseService.getLeaseById(mockContext, testLease.luid);

      expect(result.data.documents).toHaveLength(1);
      expect(result.data.documents[0].url).toBe('https://signed/s3-key-test');
    });

    it('returns signed avatar links for the tenant and the lease creator', async () => {
      const avatar = (key: string) => ({
        url: `https://bucket.s3.amazonaws.com/${key}`,
        filename: key,
        key,
      });
      await Profile.updateOne(
        { user: testTenant._id },
        { $set: { 'personalInfo.avatar': avatar('profile/tenant.png') } }
      );
      await Profile.updateOne(
        { user: testManager._id },
        { $set: { 'personalInfo.avatar': avatar('profile/manager.png') } }
      );
      const mockContext = {
        request: { params: { cuid: testClient.cuid } },
        currentuser: {
          uid: testManager.uid,
          sub: testManager._id.toString(),
          client: { cuid: testClient.cuid, role: ROLES.ADMIN },
        },
      } as any;

      const result = await leaseService.getLeaseById(mockContext, testLease.luid);

      expect(result.data.lease.tenant.avatar.url).toBe('https://signed/profile/tenant.png');
      expect(result.data.lease.createdBy.personalInfo.avatar.url).toBe(
        'https://signed/profile/manager.png'
      );
    });

    it('should throw error for non-existent lease', async () => {
      const mockContext = {
        request: {
          params: {
            cuid: testClient.cuid,
          },
        },
        currentuser: {
          uid: testManager.uid,
          sub: testManager._id.toString(),
          client: {
            cuid: testClient.cuid,
            role: ROLES.ADMIN,
          },
        },
      } as any;

      await expect(leaseService.getLeaseById(mockContext, 'non-existent-luid')).rejects.toThrow();
    });

    it('leaves the activity feed (staff names, approval notes) out for the tenant', async () => {
      const asRole = (user: any, role: string) =>
        ({
          request: { params: { cuid: testClient.cuid } },
          currentuser: {
            uid: user.uid,
            sub: user._id.toString(),
            client: { cuid: testClient.cuid, role },
          },
        }) as any;

      const managerView = await leaseService.getLeaseById(
        asRole(testManager, ROLES.ADMIN),
        testLease.luid
      );
      const tenantView = await leaseService.getLeaseById(
        asRole(testTenant, ROLES.TENANT),
        testLease.luid
      );

      expect(managerView.data.activity.length).toBeGreaterThan(0);
      expect(tenantView.data.activity).toEqual([]);
    });
  });

  describe('getLeaseStats', () => {
    it("counts only the tenant's own leases for a tenant", async () => {
      await Lease.create({
        ...testLease.toObject(),
        _id: new Types.ObjectId(),
        luid: `lease-other-${Date.now()}`,
        leaseNumber: `LEASE-OTHER-${Date.now()}`,
        tenantId: new Types.ObjectId(),
        status: LeaseStatus.DRAFT,
        signatures: [],
        eSignature: undefined,
      });
      const asRole = (user: any, role: string) =>
        ({ sub: user._id.toString(), client: { cuid: testClient.cuid, role } }) as any;

      const managerStats = await leaseService.getLeaseStats(
        testClient.cuid,
        {},
        asRole(testManager, ROLES.ADMIN)
      );
      const tenantStats = await leaseService.getLeaseStats(
        testClient.cuid,
        {},
        asRole(testTenant, ROLES.TENANT)
      );
      const tenantLeaseCount = await Lease.countDocuments({
        cuid: testClient.cuid,
        tenantId: testTenant._id,
        deletedAt: null,
      });

      expect(managerStats.data.totalLeases).toBeGreaterThan(tenantStats.data.totalLeases);
      expect(tenantStats.data.totalLeases).toBe(tenantLeaseCount);
    });
  });

  describe('getFilteredLeases', () => {
    it('should return leases with pagination', async () => {
      const _mockContext = {
        currentuser: {
          uid: testManager.uid,
          sub: testManager._id.toString(),
          client: {
            cuid: testClient.cuid,
            role: ROLES.ADMIN,
          },
        },
      } as any;

      const result = await leaseService.getFilteredLeases(
        testClient.cuid,
        {},
        { limit: 10, skip: 0 }
      );

      expect(result.items).toBeInstanceOf(Array);
      expect(result.pagination).toBeDefined();
      expect(result?.pagination?.total).toBeGreaterThan(0);
    });

    it('should filter leases by status', async () => {
      const _mockContext = {
        currentuser: {
          uid: testManager.uid,
          sub: testManager._id.toString(),
          client: {
            cuid: testClient.cuid,
            role: ROLES.ADMIN,
          },
        },
      } as any;

      const result = await leaseService.getFilteredLeases(
        testClient.cuid,
        { status: LeaseStatus.ACTIVE },
        { limit: 10, skip: 0 }
      );

      expect(result.items).toBeInstanceOf(Array);
      // All returned leases should be active
      result.items.forEach((lease: any) => {
        expect(lease.status).toBe(LeaseStatus.ACTIVE);
      });
    });

    describe('tenant context enforcement', () => {
      let draftLease: any;
      let pendingSignatureLease: any;

      beforeEach(async () => {
        // Seed a DRAFT lease belonging to the testTenant
        draftLease = await Lease.create({
          luid: `lease-draft-tenant-${Date.now()}`,
          cuid: testClient.cuid,

          tenantId: testTenant._id,
          property: { id: testProperty._id, address: testProperty.address.fullAddress },
          duration: { startDate: new Date('2025-06-01'), endDate: new Date('2026-06-01') },
          fees: {
            rentAmount: 120000,
            securityDeposit: 240000,
            rentDueDay: 1,
            currency: 'USD',
            acceptedPaymentMethod: 'e-transfer',
          },
          status: LeaseStatus.DRAFT,
          approvalStatus: 'draft',
          type: LeaseType.FIXED_TERM,
          leaseNumber: `LEASE-DRAFT-CTX-${Date.now()}`,
          createdBy: testManager._id,
        });

        // Seed a PENDING_SIGNATURE lease belonging to the testTenant
        pendingSignatureLease = await Lease.create({
          luid: `lease-pending-sig-${Date.now()}`,
          cuid: testClient.cuid,

          tenantId: testTenant._id,
          property: { id: testProperty._id, address: testProperty.address.fullAddress },
          duration: { startDate: new Date('2025-07-01'), endDate: new Date('2026-07-01') },
          fees: {
            rentAmount: 130000,
            securityDeposit: 260000,
            rentDueDay: 1,
            currency: 'USD',
            acceptedPaymentMethod: 'e-transfer',
          },
          status: LeaseStatus.PENDING_SIGNATURE,
          approvalStatus: 'approved',
          type: LeaseType.FIXED_TERM,
          leaseNumber: `LEASE-PENDING-CTX-${Date.now()}`,
          createdBy: testManager._id,
          leaseDocuments: [
            {
              url: 'https://test.com/lease.pdf',
              key: 's3-key-pending',
              filename: 'lease.pdf',
              documentType: 'lease_agreement',
              uploadedAt: new Date(),
              uploadedBy: testManager._id,
            },
          ],
        });
      });

      afterEach(async () => {
        if (draftLease) await Lease.findByIdAndDelete(draftLease._id);
        if (pendingSignatureLease) await Lease.findByIdAndDelete(pendingSignatureLease._id);
      });

      it('should exclude DRAFT leases when called with a tenant context', async () => {
        const tenantContext = {
          currentuser: {
            uid: testTenant.uid,
            sub: testTenant._id.toString(),
            client: { cuid: testClient.cuid, role: ROLES.TENANT },
          },
        } as any;

        const result = await leaseService.getFilteredLeases(
          testClient.cuid,
          {},
          { limit: 50, skip: 0 },
          tenantContext
        );

        expect(result.items).toBeInstanceOf(Array);
        const statuses = result.items.map((l: any) => l.status);
        expect(statuses).not.toContain(LeaseStatus.DRAFT);
        expect(statuses).not.toContain(LeaseStatus.PENDING_SIGNATURE);
        expect(statuses).not.toContain(LeaseStatus.DRAFT_RENEWAL);
        expect(statuses).not.toContain(LeaseStatus.CANCELLED);
        expect(statuses).not.toContain(LeaseStatus.READY_FOR_SIGNATURE);
      });

      it('should strip DRAFT from explicit status filter for tenant callers and fall back to allowed list', async () => {
        const tenantContext = {
          currentuser: {
            uid: testTenant.uid,
            sub: testTenant._id.toString(),
            client: { cuid: testClient.cuid, role: ROLES.TENANT },
          },
        } as any;

        // Requesting only DRAFT — should be overridden to full allowed list
        const result = await leaseService.getFilteredLeases(
          testClient.cuid,
          { status: LeaseStatus.DRAFT },
          { limit: 50, skip: 0 },
          tenantContext
        );

        expect(result.items).toBeInstanceOf(Array);
        result.items.forEach((lease: any) => {
          expect([LeaseStatus.ACTIVE, LeaseStatus.EXPIRED, LeaseStatus.TERMINATED]).toContain(
            lease.status
          );
        });
      });

      it("should scope results to the tenant's own leases via tenantId enforcement", async () => {
        // Create a second tenant to verify isolation
        const otherTenant = await createTestTenantUser(testClient.cuid, testClient._id);

        const otherTenantLease = await Lease.create({
          luid: `lease-other-tenant-${Date.now()}`,
          cuid: testClient.cuid,

          tenantId: otherTenant._id,
          property: { id: testProperty._id, address: testProperty.address.fullAddress },
          duration: { startDate: new Date('2025-08-01'), endDate: new Date('2026-08-01') },
          fees: {
            rentAmount: 140000,
            securityDeposit: 280000,
            rentDueDay: 1,
            currency: 'USD',
            acceptedPaymentMethod: 'e-transfer',
          },
          status: LeaseStatus.ACTIVE,
          approvalStatus: 'approved',
          type: LeaseType.FIXED_TERM,
          leaseNumber: `LEASE-OTHER-TENANT-${Date.now()}`,
          createdBy: testManager._id,
          signedDate: new Date(),
          signingMethod: 'electronic',
          eSignature: { status: ILeaseESignatureStatusEnum.SIGNED, provider: 'boldsign' },
          signatures: [
            {
              userId: otherTenant._id,
              signedAt: new Date(),
              role: 'tenant',
              signatureMethod: 'electronic',
            },
          ],
          leaseDocuments: [
            {
              url: 'https://test.com/lease.pdf',
              key: 's3-key',
              filename: 'lease.pdf',
              documentType: 'lease_agreement',
              uploadedAt: new Date(),
              uploadedBy: testManager._id,
            },
          ],
        });

        try {
          const tenantContext = {
            currentuser: {
              uid: testTenant.uid,
              sub: testTenant._id.toString(),
              client: { cuid: testClient.cuid, role: ROLES.TENANT },
            },
          } as any;

          const result = await leaseService.getFilteredLeases(
            testClient.cuid,
            {},
            { limit: 50, skip: 0 },
            tenantContext
          );

          // The service maps the populated tenant to { id, uid, email, fullName }
          const returnedTenantIds = result.items.map((l: any) => l.tenant?.id);
          expect(returnedTenantIds.length).toBeGreaterThan(0);

          // Should only include leases belonging to testTenant
          returnedTenantIds.forEach((tid: string) => {
            expect(tid).toBe(testTenant._id.toString());
          });

          // The other tenant's lease should not appear
          const returnedLuids = result.items.map((l: any) => l.luid);
          expect(returnedLuids).not.toContain(otherTenantLease.luid);
        } finally {
          await Lease.findByIdAndDelete(otherTenantLease._id);
        }
      });

      it('should not enforce tenant restrictions when caller is admin (no context)', async () => {
        const result = await leaseService.getFilteredLeases(
          testClient.cuid,
          {},
          { limit: 50, skip: 0 }
        );

        expect(result.items).toBeInstanceOf(Array);
        const statuses = result.items.map((l: any) => l.status);
        // DRAFT lease seeded in beforeEach should be visible
        expect(statuses).toContain(LeaseStatus.DRAFT);
      });
    });
  });

  describe('getLeaseStats', () => {
    it('should return lease statistics', async () => {
      const result = await leaseService.getLeaseStats(testClient.cuid);

      expect(result.success).toBe(true);
      expect(result.data).toBeDefined();
      // Stats should include various metrics
      expect(typeof result.data).toBe('object');
    });
  });

  describe('Renewal Edge Cases', () => {
    let activeLeaseForRenewal: any;
    let renewalProperty: any;
    let renewalTenant: any;

    beforeEach(async () => {
      // Create a property and tenant for renewal tests
      renewalProperty = await createTestProperty(testClient.cuid, testClient._id, {
        propertyType: 'house',
      });

      renewalTenant = await createTestTenantUser(testClient.cuid, testClient._id);

      // Create an active lease that can be renewed
      const leaseData = {
        tenantId: renewalTenant._id,
        property: {
          id: renewalProperty._id,
          address: renewalProperty.address.street,
        },
        duration: {
          startDate: new Date('2025-01-01'),
          endDate: new Date('2025-12-31'),
          moveInDate: new Date('2025-01-01'),
        },
        fees: {
          rentAmount: 2000,
          securityDeposit: 2000,
          rentDueDay: 1,
          currency: 'USD',
          acceptedPaymentMethod: 'e-transfer' as const,
        },
        signingMethod: 'electronic' as const,
        eSignature: {
          provider: 'boldsign' as const,
          status: ILeaseESignatureStatusEnum.SIGNED,
        },
        renewalOptions: {
          autoRenew: true,
          autoApproveRenewal: false,
          renewalTermMonths: 12,
          noticePeriodDays: 30,
          daysBeforeExpiryToGenerateRenewal: 30,
          daysBeforeExpiryToAutoSendSignature: 14,
          enableAutoSendForSignature: true,
        },
        leaseDocuments: [
          {
            url: 'https://test.com/lease.pdf',
            key: 's3-key-test',
            filename: 'lease.pdf',
            documentType: 'lease_agreement' as const,
            uploadedAt: new Date(),
            uploadedBy: testManager._id,
          },
        ],
      };

      activeLeaseForRenewal = await Lease.create({
        ...leaseData,
        cuid: testClient.cuid,
        status: LeaseStatus.ACTIVE,
        approvalStatus: 'approved',
        createdBy: testManager._id,
        signedDate: new Date('2024-12-15'),
        signatures: [
          {
            userId: renewalTenant._id,
            role: 'tenant',
            signedAt: new Date('2024-12-15'),
            signatureMethod: 'electronic',
          },
        ],
      });
    });

    describe('on an Ontario property', () => {
      beforeEach(async () => {
        await Property.findByIdAndUpdate(renewalProperty._id, {
          'address.state': 'Ontario',
          'address.country': 'Canada',
        });
      });

      it('rejects a renewal that adds a late fee', async () => {
        await expect(
          leaseService.createDraftLeaseRenewal(
            testClient.cuid,
            activeLeaseForRenewal.luid,
            { fees: { lateFeeAmount: 50 } } as any,
            null
          )
        ).rejects.toMatchObject({ errorInfo: { 'fees.lateFeeAmount': expect.any(Array) } });
      });

      it('still renews an older lease with a late fee when the money terms are unchanged', async () => {
        await Lease.findByIdAndUpdate(activeLeaseForRenewal._id, { 'fees.lateFeeAmount': 5000 });

        const result = await leaseService.createDraftLeaseRenewal(
          testClient.cuid,
          activeLeaseForRenewal.luid,
          {},
          null
        );

        expect(result.success).toBe(true);
      });
    });

    it('should auto-approve renewal when autoApproveRenewal is true', async () => {
      // Update lease to have autoApproveRenewal: true
      await Lease.findByIdAndUpdate(activeLeaseForRenewal._id, {
        'renewalOptions.autoApproveRenewal': true,
      });

      // Create renewal via system call (null context)
      const result = await leaseService.createDraftLeaseRenewal(
        testClient.cuid,
        activeLeaseForRenewal.luid,
        {},
        null
      );

      expect(result.success).toBe(true);
      expect(result.data.status).toBe('draft_renewal');
      // Should be auto-approved
      expect(result.data.approvalStatus).toBe('approved');
      expect(result.data.previousLeaseId?.toString()).toBe(activeLeaseForRenewal._id.toString());
    });

    it('should return renewal form money in major units (dollars), not cents', async () => {
      await Lease.findByIdAndUpdate(activeLeaseForRenewal._id, {
        'fees.rentAmount': 210050,
        'fees.securityDeposit': 300000,
        petPolicy: { allowed: true, maxPets: 1, deposit: 25000, monthlyFee: 3500 },
      });

      const result = await leaseService.getRenewalFormData(
        {
          request: { params: { cuid: testClient.cuid } },
          currentuser: { sub: testManager._id.toString(), client: { cuid: testClient.cuid } },
        } as any,
        activeLeaseForRenewal.luid
      );

      // the form sends these public ids back with the renewal
      expect(result.data.property).toEqual(
        expect.objectContaining({ pid: renewalProperty.pid, puid: '', managedBy: '' })
      );
      expect(result.data.property).not.toHaveProperty('id');
      expect(result.data.tenantInfo).toEqual({ uid: renewalTenant.uid });
      expect(result.data.fees.rentAmount).toBe(2100.5);
      expect(result.data.fees.securityDeposit).toBe(3000);
      expect(result.data.petPolicy).toEqual(
        expect.objectContaining({ allowed: true, maxPets: 1, deposit: 250, monthlyFee: 35 })
      );
    });

    it('should store renewal fee and pet fee edits (major units) in cents, keeping other fees', async () => {
      await Lease.findByIdAndUpdate(activeLeaseForRenewal._id, {
        petPolicy: { allowed: true, maxPets: 2, deposit: 20000, monthlyFee: 2500 },
      });

      const result = await leaseService.createDraftLeaseRenewal(
        testClient.cuid,
        activeLeaseForRenewal.luid,
        { fees: { rentAmount: 2100 }, petPolicy: { monthlyFee: 30 } } as any,
        null
      );

      expect(result.success).toBe(true);
      expect(result.data.fees.rentAmount).toBe(210000);
      expect(result.data.fees.securityDeposit).toBe(2000); // carried over unchanged (cents)
      expect(result.data.fees.rentDueDay).toBe(1);
      expect(result.data.petPolicy?.monthlyFee).toBe(3000);
      expect(result.data.petPolicy?.deposit).toBe(20000);
      expect(result.data.petPolicy?.maxPets).toBe(2);
    });

    it('should reject an invalid renewal duration with a 400 and its validation message', async () => {
      await expect(
        leaseService.createDraftLeaseRenewal(
          testClient.cuid,
          activeLeaseForRenewal.luid,
          {
            duration: { startDate: new Date('2026-12-31'), endDate: new Date('2026-01-01') },
          } as any,
          null
        )
      ).rejects.toMatchObject({
        statusCode: 400,
        message: 'Renewal start date must be before end date',
      });

      const renewalCount = await Lease.countDocuments({
        previousLeaseId: activeLeaseForRenewal._id,
      });
      expect(renewalCount).toBe(0);
    });

    it('should require approval when autoApproveRenewal is not set (default behavior)', async () => {
      // autoApproveRenewal = undefined (use schema default)
      await Lease.findByIdAndUpdate(activeLeaseForRenewal._id, {
        $unset: { 'renewalOptions.autoApproveRenewal': '' },
      });

      const result = await leaseService.createDraftLeaseRenewal(
        testClient.cuid,
        activeLeaseForRenewal.luid,
        {},
        null // System call
      );

      expect(result.success).toBe(true);
      expect(result.data.status).toBe('draft_renewal');
      expect(result.data.approvalStatus).toBe('pending');
    });

    it('should prevent duplicate renewal creation with unique index', async () => {
      // Create first renewal
      const firstResult = await leaseService.createDraftLeaseRenewal(
        testClient.cuid,
        activeLeaseForRenewal.luid,
        {},
        null
      );

      expect(firstResult.success).toBe(true);
      const firstRenewalId = firstResult.data._id.toString();

      // Attempt to create second renewal - for system calls, returns existing
      const secondResult = await leaseService.createDraftLeaseRenewal(
        testClient.cuid,
        activeLeaseForRenewal.luid,
        {},
        null
      );

      // System call returns existing renewal (success: true, same ID)
      expect(secondResult.success).toBe(true);
      expect(secondResult.data._id.toString()).toBe(firstRenewalId);
    });

    it('should skip auto-send for manual signing method renewals', async () => {
      // Update lease to manual signing
      await Lease.findByIdAndUpdate(activeLeaseForRenewal._id, {
        signingMethod: 'manual',
        'renewalOptions.autoApproveRenewal': true,
      });

      // Create auto-approved renewal
      const renewalResult = await leaseService.createDraftLeaseRenewal(
        testClient.cuid,
        activeLeaseForRenewal.luid,
        {},
        null
      );

      // Manually update renewal to ready_for_signature with manual signing
      await Lease.findByIdAndUpdate(renewalResult.data._id, {
        status: 'ready_for_signature',
        signingMethod: 'manual',
      });

      // Attempt auto-send (should skip silently without marking as failure)
      await leaseService.autoSendRenewalsForSignature();

      // Check that autoSendInfo was NOT updated (manual signing is intentional, not a failure)
      const updatedRenewal = await Lease.findById(renewalResult.data._id);
      expect(updatedRenewal!.autoSendInfo?.failureReason).toBeUndefined();
      expect(updatedRenewal!.autoSendInfo?.failedAt).toBeUndefined();
    });

    it('should not flag renewals without a stored provider as no_provider (schema default applies)', async () => {
      await Lease.findByIdAndUpdate(activeLeaseForRenewal._id, {
        'renewalOptions.autoApproveRenewal': true,
        'renewalOptions.enableAutoSendForSignature': true,
      });

      const renewalResult = await leaseService.createDraftLeaseRenewal(
        testClient.cuid,
        activeLeaseForRenewal.luid,
        {},
        null
      );

      // An `undefined` value is dropped from updates, so the provider must be unset explicitly
      await Lease.findByIdAndUpdate(renewalResult.data._id, {
        status: 'ready_for_signature',
        signingMethod: 'electronic',
        $unset: { 'eSignature.provider': '' },
      });

      await leaseService.autoSendRenewalsForSignature();

      // Hydration fills in the 'boldsign' default once the cron selects the provider
      const updatedRenewal = await Lease.findById(renewalResult.data._id);
      expect(updatedRenewal!.autoSendInfo?.failureReason).not.toBe('no_provider');
    });

    describe('leasing ownership checks (the same rules for form-created and imported properties)', () => {
      const actor = () =>
        ({
          currentuser: {
            sub: testManager._id.toString(),
            uid: testManager.uid,
            fullname: 'Test Manager',
            client: { cuid: testClient.cuid, role: ROLES.ADMIN },
          },
          request: { params: { cuid: testClient.cuid } },
        }) as any;
      const setProperty = (set: Record<string, unknown>, unset: Record<string, ''> = {}) =>
        Property.collection.updateOne(
          { _id: renewalProperty._id },
          { $set: set, ...(Object.keys(unset).length && { $unset: unset }) }
        );

      it('skips an automatic renewal when the property is no longer verified', async () => {
        await setProperty({ verificationStatus: 'unverified' });

        await expect(
          leaseService.createDraftLeaseRenewal(
            testClient.cuid,
            activeLeaseForRenewal.luid,
            {},
            null
          )
        ).rejects.toMatchObject({ statusCode: 400 });
        expect(await Lease.countDocuments({ previousLeaseId: activeLeaseForRenewal._id })).toBe(0);
      });

      it('allows the renewal while a verification grace period is active', async () => {
        await setProperty({
          verificationStatus: 'unverified',
          verificationGracePeriod: {
            expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
            grantedBy: testManager._id,
          },
        });

        const result = await leaseService.createDraftLeaseRenewal(
          testClient.cuid,
          activeLeaseForRenewal.luid,
          {},
          null
        );
        expect(result.success).toBe(true);
      });

      it("blocks a renewal once an external owner's management agreement has expired", async () => {
        await setProperty({
          owner: { type: 'external_owner', name: 'Owner', email: 'owner@example.com' },
          authorization: { isActive: true, expiresAt: new Date(Date.now() - 1000) },
        });

        await expect(
          leaseService.createDraftLeaseRenewal(
            testClient.cuid,
            activeLeaseForRenewal.luid,
            {},
            null
          )
        ).rejects.toMatchObject({ statusCode: 400 });
      });

      it('blocks approving a draft renewal whose property lost its verification', async () => {
        const renewal = await leaseService.createDraftLeaseRenewal(
          testClient.cuid,
          activeLeaseForRenewal.luid,
          {},
          null
        );
        await setProperty({ verificationStatus: 'unverified' });

        await expect(
          leaseService.approveLease(testClient.cuid, renewal.data.luid, actor().currentuser)
        ).rejects.toMatchObject({ statusCode: 400 });
        expect((await Lease.findById(renewal.data._id))!.status).toBe(LeaseStatus.DRAFT_RENEWAL);
      });

      describe('manual activation', () => {
        let readyLease: any;

        beforeEach(async () => {
          readyLease = await Lease.create({
            cuid: testClient.cuid,
            tenantId: renewalTenant._id,
            property: { id: renewalProperty._id, address: renewalProperty.address.street },
            duration: {
              startDate: new Date('2026-01-01'),
              endDate: new Date('2026-12-31'),
              moveInDate: new Date('2026-01-01'),
            },
            fees: {
              rentAmount: 2000,
              securityDeposit: 2000,
              rentDueDay: 1,
              currency: 'USD',
              acceptedPaymentMethod: 'e-transfer',
            },
            type: LeaseType.FIXED_TERM,
            signingMethod: 'manual',
            status: LeaseStatus.READY_FOR_SIGNATURE,
            approvalStatus: 'approved',
            createdBy: testManager._id,
          });
        });

        const activate = () =>
          leaseService.activateLease(
            testClient.cuid,
            readyLease.luid,
            { signedDate: daysFromToday(-1) },
            actor(),
            [signedLeaseFile()]
          );

        it('is blocked when ownership verification has lapsed', async () => {
          await setProperty({ verificationStatus: 'unverified' });

          await expect(activate()).rejects.toMatchObject({ statusCode: 400 });
          expect((await Lease.findById(readyLease._id))!.status).toBe(
            LeaseStatus.READY_FOR_SIGNATURE
          );
        });

        it("doesn't need a management agreement (the external owner signs directly)", async () => {
          await setProperty(
            { owner: { type: 'external_owner', name: 'Owner', email: 'owner@example.com' } },
            { authorization: '' }
          );

          const result = await activate();
          expect(result.success).toBe(true);
        });
      });
    });
  });
});

describe('LeaseService Integration Tests - Workflow Regressions', () => {
  let leaseService: LeaseService;
  let leaseRenewalService: LeaseRenewalService;
  let emitterService: EventEmitterService;
  let client: any;
  let manager: any;
  let tenant: any;
  let property: any;
  const addToPdfQueue = jest.fn();
  const daysFromNow = (days: number) => new Date(Date.now() + days * 24 * 60 * 60 * 1000);

  const managerContext = (params: Record<string, string> = {}) =>
    ({
      request: { params: { cuid: client.cuid, ...params } },
      currentuser: {
        uid: manager.uid,
        sub: manager._id.toString(),
        fullname: 'Mia Manager',
        client: { cuid: client.cuid, role: ROLES.MANAGER },
      },
    }) as any;

  const leaseDocument = () => ({
    url: 'https://test.com/lease.pdf',
    key: `s3-key-${Date.now()}`,
    filename: 'lease.pdf',
    documentType: 'lease_agreement',
    status: 'active',
    uploadedAt: new Date(),
    uploadedBy: manager._id,
  });

  const createLeaseFixture = (overrides: Record<string, any> = {}): Promise<any> =>
    Lease.create({
      cuid: client.cuid,
      tenantId: tenant._id,
      property: { id: property._id, address: property.address.fullAddress },
      duration: { startDate: daysFromNow(-60), endDate: daysFromNow(300) },
      fees: {
        rentAmount: 150000,
        securityDeposit: 300000,
        rentDueDay: 1,
        currency: 'USD',
        acceptedPaymentMethod: 'e-transfer',
      },
      status: LeaseStatus.ACTIVE,
      approvalStatus: 'approved',
      type: LeaseType.FIXED_TERM,
      leaseNumber: `LEASE-${new Types.ObjectId().toString()}`,
      createdBy: manager._id,
      signedDate: daysFromNow(-61),
      signingMethod: 'electronic',
      eSignature: { status: ILeaseESignatureStatusEnum.SIGNED, provider: 'boldsign' },
      signatures: [
        { userId: tenant._id, signedAt: new Date(), role: 'tenant', signatureMethod: 'electronic' },
      ],
      leaseDocuments: [leaseDocument()],
      ...overrides,
    } as any);

  beforeAll(async () => {
    setupAllExternalMocks();
    await Lease.init();
    const services = setupServices();
    leaseService = services.leaseService;
    leaseRenewalService = services.leaseRenewalService;
    emitterService = services.emitterService;
    (mockQueue as any).addToPdfQueue = addToPdfQueue;
  });

  afterAll(() => {
    delete (mockQueue as any).addToPdfQueue;
  });

  beforeEach(async () => {
    await clearTestDatabase();
    addToPdfQueue.mockReset();
    addToPdfQueue.mockResolvedValue({ id: 'pdf-job-1' });
    client = await createTestClient();
    manager = await createTestManagerUser(client.cuid, client._id);
    tenant = await createTestTenantUser(client.cuid, client._id);
    property = await createTestProperty(client.cuid, client._id, { propertyType: 'house' });
  });

  it('queues lease PDF generation with the lease ObjectId, not the luid', async () => {
    const lease = await createLeaseFixture();

    const result = await leaseService.queueLeasePdfGeneration(
      lease.luid,
      client.cuid,
      managerContext()
    );

    expect(result.success).toBe(true);
    expect(addToPdfQueue).toHaveBeenCalledWith(
      expect.objectContaining({
        resource: expect.objectContaining({ resourceId: lease._id.toString() }),
      })
    );
  });

  it('approves a draft renewal for signature (audit entries pass schema validation)', async () => {
    const original = await createLeaseFixture();
    const renewal = await createLeaseFixture({
      previousLeaseId: original._id,
      status: LeaseStatus.DRAFT_RENEWAL,
      approvalStatus: 'pending',
      duration: { startDate: daysFromNow(301), endDate: daysFromNow(666) },
      signingMethod: 'electronic',
      signatures: [],
      signedDate: undefined,
      leaseDocuments: [],
    });

    const result = await leaseRenewalService.approveRenewalForSignature(
      client.cuid,
      renewal.luid,
      managerContext().currentuser
    );

    expect(result.success).toBe(true);
    const saved = await Lease.findById(renewal._id).lean();
    expect(saved!.status).toBe(LeaseStatus.READY_FOR_SIGNATURE);
    expect(saved!.approvalStatus).toBe('approved');
    expect(saved!.lastModifiedBy!.at(-1)!.action).toBe('updated');
    expect(addToPdfQueue).toHaveBeenCalledWith(
      expect.objectContaining({
        resource: expect.objectContaining({ resourceId: renewal._id.toString() }),
      })
    );
  });

  it('applies a yearly rent change when approving a draft renewal of a yearly lease', async () => {
    const yearlyFees = {
      rentAmount: 200000,
      annualRentAmount: 2400000,
      paymentFrequency: 'annual',
      securityDeposit: 0,
      rentDueDay: 1,
      currency: 'USD',
      acceptedPaymentMethod: 'bank-transfer',
    };
    const original = await createLeaseFixture({ fees: yearlyFees });
    const renewal = await createLeaseFixture({
      previousLeaseId: original._id,
      status: LeaseStatus.DRAFT_RENEWAL,
      approvalStatus: 'pending',
      duration: { startDate: daysFromNow(301), endDate: daysFromNow(666) },
      fees: yearlyFees,
      signingMethod: 'electronic',
      signatures: [],
      signedDate: undefined,
      leaseDocuments: [],
    });

    // The manager raises the yearly rent (major units, as the renewal form sends it)
    await leaseRenewalService.approveRenewalForSignature(
      client.cuid,
      renewal.luid,
      managerContext().currentuser,
      { fees: { annualRentAmount: 26400 } } as any
    );

    const saved = await Lease.findById(renewal._id).lean();
    expect(saved!.fees.annualRentAmount).toBe(2640000);
    expect(saved!.fees.rentAmount).toBe(220000); // monthly follows the yearly amount
    expect(saved!.fees.paymentFrequency).toBe('annual');
  });

  it('keeps a USD renewal of a naira property paid outside the app', async () => {
    await Property.updateOne({ _id: property._id }, { $set: { 'fees.currency': 'NGN' } });
    const usdFees = {
      rentAmount: 200000,
      securityDeposit: 0,
      rentDueDay: 1,
      currency: 'USD',
      acceptedPaymentMethod: 'bank-transfer',
    };
    const original = await createLeaseFixture({ fees: usdFees });
    const renewal = await createLeaseFixture({
      previousLeaseId: original._id,
      status: LeaseStatus.DRAFT_RENEWAL,
      approvalStatus: 'pending',
      duration: { startDate: daysFromNow(301), endDate: daysFromNow(666) },
      fees: usdFees,
      signingMethod: 'electronic',
      signatures: [],
      signedDate: undefined,
      leaseDocuments: [],
    });

    await expect(
      leaseRenewalService.approveRenewalForSignature(
        client.cuid,
        renewal.luid,
        managerContext().currentuser,
        { fees: { acceptedPaymentMethod: 'auto-debit' } } as any
      )
    ).rejects.toMatchObject({ errorInfo: { 'fees.currency': expect.any(Array) } });

    const saved = await Lease.findById(renewal._id).lean();
    expect(saved!.status).toBe(LeaseStatus.DRAFT_RENEWAL);
    expect(saved!.fees.acceptedPaymentMethod).toBe('bank-transfer');
    expect(saved!.fees.currency).toBe('USD');
  });

  it('refuses to switch a renewal to yearly rent outside a market that offers it', async () => {
    // The test property is in the USA, where rent is monthly
    const original = await createLeaseFixture();
    const renewal = await createLeaseFixture({
      previousLeaseId: original._id,
      status: LeaseStatus.DRAFT_RENEWAL,
      approvalStatus: 'pending',
      duration: { startDate: daysFromNow(301), endDate: daysFromNow(666) },
      signingMethod: 'electronic',
      signatures: [],
      signedDate: undefined,
      leaseDocuments: [],
    });

    await expect(
      leaseRenewalService.approveRenewalForSignature(
        client.cuid,
        renewal.luid,
        managerContext().currentuser,
        { fees: { paymentFrequency: 'annual', annualRentAmount: 24000 } } as any
      )
    ).rejects.toMatchObject({ errorInfo: { 'fees.paymentFrequency': expect.any(Array) } });

    const saved = await Lease.findById(renewal._id).lean();
    expect(saved!.status).toBe(LeaseStatus.DRAFT_RENEWAL);
    expect(saved!.fees.paymentFrequency ?? 'monthly').toBe('monthly');
  });

  it('auto-send cron reads the e-signature provider of ready renewals', async () => {
    const original = await createLeaseFixture({
      duration: { startDate: daysFromNow(-358), endDate: daysFromNow(7) },
    });
    const renewal = await createLeaseFixture({
      previousLeaseId: original._id,
      status: LeaseStatus.READY_FOR_SIGNATURE,
      duration: { startDate: daysFromNow(8), endDate: daysFromNow(373) },
      renewalOptions: { enableAutoSendForSignature: true, daysBeforeExpiryToAutoSendSignature: 14 },
      eSignature: { status: ILeaseESignatureStatusEnum.NOT_SENT, provider: 'boldsign' },
      signatures: [],
      signedDate: undefined,
    });
    const sendForSignature = jest.fn().mockResolvedValue({ success: true });

    await leaseRenewalService.autoSendRenewalsForSignature(sendForSignature);

    const saved = await Lease.findById(renewal._id).lean();
    expect(saved!.autoSendInfo?.failureReason).toBeUndefined();
    expect(sendForSignature).toHaveBeenCalledTimes(1);
  });

  it('auto-approved renewals take the original signing method, queue their PDF and become ready for signature', async () => {
    const original = await createLeaseFixture({
      duration: { startDate: daysFromNow(-335), endDate: daysFromNow(30) },
      renewalOptions: {
        autoRenew: true,
        autoApproveRenewal: true,
        renewalTermMonths: 12,
        noticePeriodDays: 60,
        daysBeforeExpiryToGenerateRenewal: 30,
      },
    });

    await leaseRenewalService.processAutoRenewals();

    const renewal = await Lease.findOne({ previousLeaseId: original._id }).lean();
    expect(renewal).not.toBeNull();
    expect(renewal!.status).toBe(LeaseStatus.READY_FOR_SIGNATURE);
    expect(renewal!.approvalStatus).toBe('approved');
    expect(renewal!.signingMethod).toBe('electronic');
    expect(renewal!.approvalDetails!.map((entry) => entry.action)).toEqual(['created', 'approved']);
    expect(addToPdfQueue).toHaveBeenCalledWith(
      expect.objectContaining({
        resource: expect.objectContaining({ resourceId: renewal!._id.toString() }),
      })
    );
  });

  it('applies the immediate-termination exemption from reasonCode', async () => {
    const lease = await createLeaseFixture();
    const terminationDate = daysFromNow(5);

    await expect(
      leaseService.terminateLease(
        client.cuid,
        lease.luid,
        { terminationDate, terminationReason: 'Fire made the unit uninhabitable' },
        managerContext()
      )
    ).rejects.toBeInstanceOf(ValidationRequestError);

    const result = await leaseService.terminateLease(
      client.cuid,
      lease.luid,
      {
        terminationDate,
        terminationReason: 'Fire made the unit uninhabitable',
        reasonCode: 'emergency',
      },
      managerContext()
    );

    expect(result.data.status).toBe(LeaseStatus.TERMINATED);
  });

  describe('manual activation', () => {
    const readyForSignature = (overrides: Record<string, any> = {}) =>
      createLeaseFixture({
        status: LeaseStatus.READY_FOR_SIGNATURE,
        signingMethod: 'manual',
        eSignature: { status: ILeaseESignatureStatusEnum.NOT_SENT },
        signatures: [],
        signedDate: undefined,
        leaseDocuments: [],
        ...overrides,
      });

    const activate = (lease: any, data: Record<string, any> = {}, files = [signedLeaseFile()]) =>
      leaseService.activateLease(
        client.cuid,
        lease.luid,
        { signedDate: daysFromNow(-2), ...data } as any,
        managerContext(),
        files
      );

    afterEach(() => jest.restoreAllMocks());

    it('activates with the signed copy stored as signed_lease and a valid ACTIVE lease', async () => {
      const lease = await readyForSignature({ leaseDocuments: [leaseDocument()] });
      const signedDate = daysFromNow(-2);

      const result = await activate(lease, { signedDate });

      expect(result.success).toBe(true);
      const saved = await Lease.findById(lease._id);
      expect(saved!.status).toBe(LeaseStatus.ACTIVE);
      expect(saved!.signingMethod).toBe('manual');
      expect(saved!.signedDate?.getTime()).toBe(signedDate.getTime());
      expect(saved!.activatedBy?.toString()).toBe(manager._id.toString());
      expect(saved!.activatedAt).toBeInstanceOf(Date);
      expect(saved!.lastModifiedBy!.at(-1)!.action).toBe('activated');

      const tenantSignature = saved!.signatures!.find((sig) => sig.role === 'tenant');
      expect(tenantSignature?.userId?.toString()).toBe(tenant._id.toString());
      expect(tenantSignature?.signatureMethod).toBe('manual');

      const signedLease = saved!.leaseDocuments!.find((doc) => doc.documentType === 'signed_lease');
      expect(signedLease).toEqual(
        expect.objectContaining({ status: 'active', filename: 'signed-lease.pdf' })
      );
      // The signed copy sits next to the agreement, it doesn't replace it
      expect(
        saved!.leaseDocuments!.find((doc) => doc.documentType === 'lease_agreement')?.status
      ).toBe('active');

      // pre('validate') holds the ACTIVE invariants (document, signedDate, method, tenant signature)
      await expect(saved!.validate()).resolves.toBeUndefined();
    });

    it('activates an approved DRAFT lease and records move-in date and notes', async () => {
      const lease = await readyForSignature({
        status: LeaseStatus.DRAFT,
        signingMethod: 'pending',
      });
      const moveInDate = daysFromNow(3);

      await activate(lease, { moveInDate, notes: 'Signed in the office' });

      const saved = await Lease.findById(lease._id).lean();
      expect(saved!.status).toBe(LeaseStatus.ACTIVE);
      expect(saved!.duration.moveInDate?.getTime()).toBe(moveInDate.getTime());
      expect(saved!.internalNotes!.at(-1)).toEqual(
        expect.objectContaining({ note: 'Signed in the office', author: 'Mia Manager' })
      );
    });

    it("records each manual signer's own identity, not the acting manager's", async () => {
      const lease = await readyForSignature();

      await activate(lease, {
        signedBy: [
          { name: 'Tia Tenant', email: 'tia@test.com', role: 'tenant' },
          { name: 'Cole CoTenant', email: 'cole@test.com', role: 'co_tenant' },
          { name: 'Lou Landlord', email: 'lou@test.com', role: 'landlord' },
        ],
      });

      const saved = await Lease.findById(lease._id).lean();
      expect(saved!.signatures).toHaveLength(3);
      const byRole = Object.fromEntries(saved!.signatures!.map((sig) => [sig.role, sig]));
      expect(byRole.tenant.userId?.toString()).toBe(tenant._id.toString());
      expect(byRole.co_tenant.userId).toBeUndefined();
      expect(byRole.landlord.userId).toBeUndefined();
      expect(byRole.tenant.signerInfo).toEqual({ name: 'Tia Tenant', email: 'tia@test.com' });
      expect(byRole.co_tenant.coTenantInfo).toEqual(
        expect.objectContaining({ name: 'Cole CoTenant', email: 'cole@test.com' })
      );
      expect(byRole.landlord.landlordInfo).toEqual(
        expect.objectContaining({ name: 'Lou Landlord', email: 'lou@test.com' })
      );
    });

    it('emits LEASE_ESIGNATURE_COMPLETED with the recorded signers', async () => {
      const emitSpy = jest.spyOn(emitterService, 'emit');
      const lease = await readyForSignature();

      await activate(lease, {
        signedBy: [{ name: 'Lou Landlord', email: 'lou@test.com', role: 'landlord' }],
      });

      expect(emitSpy).toHaveBeenCalledWith(
        EventTypes.LEASE_ESIGNATURE_COMPLETED,
        expect.objectContaining({
          leaseId: lease._id.toString(),
          luid: lease.luid,
          tenantId: tenant._id.toString(),
          propertyId: property._id.toString(),
          documentId: expect.stringContaining('signed-lease.pdf'),
          signers: expect.arrayContaining([
            expect.objectContaining({ role: 'tenant' }),
            expect.objectContaining({ role: 'landlord', email: 'lou@test.com' }),
          ]),
        })
      );
    });

    it('rejects a lease set up for electronic signing', async () => {
      const lease = await readyForSignature({
        signingMethod: 'electronic',
        eSignature: { status: ILeaseESignatureStatusEnum.NOT_SENT, provider: 'boldsign' },
      });

      await expect(activate(lease)).rejects.toMatchObject({
        message: 'This lease is set up for electronic signing',
      });
      expect((await Lease.findById(lease._id))!.status).toBe(LeaseStatus.READY_FOR_SIGNATURE);
    });

    it('rejects a lease that is out for e-signature', async () => {
      const lease = await readyForSignature({
        status: LeaseStatus.PENDING_SIGNATURE,
        leaseDocuments: [leaseDocument()],
      });

      await expect(activate(lease)).rejects.toBeInstanceOf(ValidationRequestError);
      expect((await Lease.findById(lease._id))!.status).toBe(LeaseStatus.PENDING_SIGNATURE);
    });

    it('rejects an unapproved lease', async () => {
      const lease = await readyForSignature({
        status: LeaseStatus.DRAFT,
        approvalStatus: 'pending',
      });

      await expect(activate(lease)).rejects.toMatchObject({
        message: expect.stringContaining('Only approved leases can activate'),
      });
      expect((await Lease.findById(lease._id))!.status).toBe(LeaseStatus.DRAFT);
    });

    it('rejects activation without the signed document', async () => {
      const lease = await readyForSignature();

      await expect(activate(lease, {}, [])).rejects.toBeInstanceOf(ValidationRequestError);
      const saved = await Lease.findById(lease._id).lean();
      expect(saved!.status).toBe(LeaseStatus.READY_FOR_SIGNATURE);
      expect(saved!.leaseDocuments).toHaveLength(0);
    });

    it('rejects staff (managers and above activate)', async () => {
      const lease = await readyForSignature();
      const staffContext = managerContext();
      staffContext.currentuser.client.role = ROLES.STAFF;

      await expect(
        leaseService.activateLease(
          client.cuid,
          lease.luid,
          { signedDate: daysFromNow(-1) },
          staffContext,
          [signedLeaseFile()]
        )
      ).rejects.toMatchObject({ statusCode: 403 });
    });
  });

  it('finds a tenant of this client whose active client is a different one', async () => {
    await Property.findByIdAndUpdate(property._id, {
      approvalStatus: 'approved',
      owner: { type: 'company_owned' },
      authorization: { isActive: true },
    });
    const multiClientTenant = await createTestUser(client.cuid, {
      activecuid: 'OTHERCLIENT1',
      cuids: [
        { cuid: 'OTHERCLIENT1', roles: [ROLES.TENANT], isConnected: true, clientDisplayName: 'A' },
        { cuid: client.cuid, roles: [ROLES.TENANT], isConnected: true, clientDisplayName: 'B' },
      ],
    });
    await createTestProfile(multiClientTenant._id, client._id, { type: 'tenant' });

    const result = await leaseService.createLease(
      client.cuid,
      {
        tenantInfo: { uid: multiClientTenant.uid },
        property: { pid: property.pid, address: property.address.fullAddress },
        duration: { startDate: daysFromNow(10), endDate: daysFromNow(375) },
        fees: {
          rentAmount: 1500,
          securityDeposit: 3000,
          rentDueDay: 1,
          currency: 'USD',
          acceptedPaymentMethod: 'e-transfer',
        },
        type: LeaseType.FIXED_TERM,
      } as any,
      managerContext()
    );

    expect(result.success).toBe(true);
    expect(result.data.tenantId.toString()).toBe(multiClientTenant._id.toString());
  });
});
