import { UserDAO } from '@dao/userDAO';
import { faker } from '@faker-js/faker';
import { LeaseDAO } from '@dao/leaseDAO';
import { PaymentDAO } from '@dao/paymentDAO';
import { PropertyDAO } from '@dao/propertyDAO';
import { InspectionDAO } from '@dao/inspectionDAO';
import { PropertyUnitDAO } from '@dao/propertyUnitDAO';
import { ROLES } from '@shared/constants/roles.constants';
import { EventTypes } from '@interfaces/events.interface';
import { mockEventEmitter } from '@tests/setup/externalMocks';
import { LeaseStatus, LeaseType } from '@interfaces/lease.interface';
import { InspectionService } from '@services/inspection/inspection.service';
import { PropertyUnit, Inspection, Property, Payment, Lease, User } from '@models/index';
import {
  InspectionStatus,
  ConditionRating,
  InspectionType,
} from '@interfaces/inspection.interface';
import {
  PaymentRecordStatus,
  PaymentRecordType,
  PaymentMethod,
} from '@interfaces/payments.interface';
import {
  createTestPropertyUnit,
  createTestProperty,
  clearTestDatabase,
  createTestClient,
  createTestUser,
} from '@tests/helpers';

// Mock only external services
const mockEmailQueue = {
  addToEmailQueue: jest.fn().mockResolvedValue({ success: true }),
  addJobToQueue: jest.fn().mockResolvedValue({ id: 'job-id' }),
  add: jest.fn(),
} as any;

describe('InspectionService Integration Tests', () => {
  let inspectionService: InspectionService;
  let inspectionDAO: InspectionDAO;
  let propertyDAO: PropertyDAO;
  let propertyUnitDAO: PropertyUnitDAO;
  let leaseDAO: LeaseDAO;
  let userDAO: UserDAO;

  beforeAll(() => {
    const inspectionModel = Inspection as any;
    inspectionDAO = new InspectionDAO({ inspectionModel });
    propertyUnitDAO = new PropertyUnitDAO({ propertyUnitModel: PropertyUnit });
    propertyDAO = new PropertyDAO({ propertyModel: Property, propertyUnitDAO });
    leaseDAO = new LeaseDAO({ leaseModel: Lease });
    userDAO = new UserDAO({ userModel: User });

    inspectionService = new InspectionService({
      subscriptionService: {
        getSubscriptionEntitlements: jest.fn().mockResolvedValue({
          success: true,
          data: { entitlements: { inspectionService: true } },
        }),
      } as any,
      s3Service: {
        signFileUrls: jest.fn(async (items: any) => items),
        getSignedUrl: jest.fn(),
      } as any,
      inspectionDAO,
      propertyUnitDAO,
      leaseDAO,
      propertyDAO,
      userDAO,
      emitterService: mockEventEmitter as any,
      notificationService: { createNotification: jest.fn() } as any,
      paymentDAO: new PaymentDAO({ paymentModel: Payment }),
      emailQueue: mockEmailQueue,
      mediaUploadService: {} as any,
      sseService: { broadcastToClient: jest.fn().mockResolvedValue(undefined) } as any,
    });
  });

  beforeEach(async () => {
    await clearTestDatabase();
    jest.clearAllMocks();
  });

  // ─── Helpers ────────────────────────────────────────────────────────────

  const setupScenario = async () => {
    const client = await createTestClient({ isVerified: true });
    const cuid = client.cuid;

    const admin = await createTestUser(cuid, { roles: [ROLES.ADMIN] });
    const approver = await createTestUser(cuid, { roles: [ROLES.ADMIN] });
    const tenant = await createTestUser(cuid, { roles: [ROLES.TENANT] });
    const property = await createTestProperty(cuid, client._id);
    const unit = await createTestPropertyUnit(cuid, property._id);

    const lease = await Lease.create({
      luid: `lease-${faker.string.alphanumeric(12)}`,
      cuid,
      tenantId: tenant._id,
      property: {
        id: property._id,
        address: property.address?.fullAddress || 'Test Address',
      },
      status: LeaseStatus.ACTIVE,
      approvalStatus: 'approved',
      type: LeaseType.FIXED_TERM,
      duration: {
        startDate: new Date(),
        endDate: new Date(Date.now() + 365 * 24 * 60 * 60 * 1000),
      },
      fees: {
        rentAmount: 2000,
        currency: 'USD',
        securityDeposit: 1500,
        acceptedPaymentMethod: 'e-transfer',
      },
      signingMethod: 'manual',
      templateType: 'generic',
      createdBy: admin._id,
      signedDate: new Date(),
      leaseDocuments: [
        {
          url: 'https://example.com/lease.pdf',
          key: 'leases/test.pdf',
          name: 'test-lease.pdf',
          filename: 'test-lease.pdf',
          status: 'active',
          uploadedAt: new Date(),
          uploadedBy: admin._id,
        },
      ],
      signatures: [
        {
          userId: tenant._id,
          role: 'tenant',
          signedAt: new Date(),
          name: 'Test Tenant',
          signatureMethod: 'manual',
        },
      ],
    } as any);

    return { client, cuid, admin, approver, tenant, property, unit, lease: lease as any };
  };

  const makeRooms = (conditions: ConditionRating[]) =>
    conditions.map((c, i) => ({
      name: `Room ${i + 1}`,
      condition: ConditionRating.NA,
      items: [
        { name: 'Walls', condition: c },
        { name: 'Floor', condition: c },
      ],
      media: [],
    }));

  // ─── Workflow Tests ─────────────────────────────────────────────────────

  describe('Move-in happy path', () => {
    it('should complete: schedule → update rooms → submit → approve', async () => {
      const { cuid, admin, approver, lease } = await setupScenario();
      const adminId = admin._id.toString();
      const approverId = approver._id.toString();

      // 1. Schedule
      const scheduleResult = await inspectionService.scheduleInspection(cuid, adminId, {
        type: InspectionType.MOVE_IN,
        leaseId: lease.luid,
        scheduledDate: new Date(Date.now() + 86400000).toISOString(),
      });

      expect(scheduleResult.success).toBe(true);
      const iuid = (scheduleResult.data as any).iuid;
      expect(iuid).toBeDefined();

      // Verify DB: status = scheduled, default rooms created
      let dbDoc = await Inspection.findOne({ iuid });
      expect(dbDoc!.status).toBe(InspectionStatus.SCHEDULED);
      expect(dbDoc!.rooms.length).toBe(4); // default rooms

      // 2. Update rooms (transitions to in_progress)
      const rooms = makeRooms([ConditionRating.EXCELLENT, ConditionRating.GOOD]);
      const updateResult = await inspectionService.updateInspection(cuid, adminId, 'admin', iuid, {
        rooms,
      });
      expect(updateResult.success).toBe(true);

      dbDoc = await Inspection.findOne({ iuid });
      expect(dbDoc!.status).toBe(InspectionStatus.IN_PROGRESS);
      expect(dbDoc!.rooms.length).toBe(2);

      // 3. Submit (computes conditionScore + overallCondition)
      const submitResult = await inspectionService.submitInspection(cuid, adminId, 'admin', iuid);
      expect(submitResult.success).toBe(true);

      dbDoc = await Inspection.findOne({ iuid });
      expect(dbDoc!.status).toBe(InspectionStatus.SUBMITTED);
      expect(dbDoc!.conditionScore).toBeDefined();
      expect(dbDoc!.conditionScore).toBeGreaterThan(0);
      expect(dbDoc!.overallCondition).toBeDefined();
      expect(dbDoc!.submittedAt).toBeDefined();

      // 4. Review (SUBMITTED → PENDING_REVIEW)
      const reviewResult = await inspectionService.reviewInspection(
        cuid,
        iuid,
        approverId,
        'admin',
        {}
      );
      expect(reviewResult.success).toBe(true);

      // 5. Approve (PENDING_REVIEW → APPROVED, by a different admin — self-approval guard)
      const approveResult = await inspectionService.approveInspection(
        cuid,
        iuid,
        approverId,
        'admin'
      );
      expect(approveResult.success).toBe(true);

      dbDoc = await Inspection.findOne({ iuid });
      expect(dbDoc!.status).toBe(InspectionStatus.APPROVED);
      expect(dbDoc!.approvedAt).toBeDefined();
    });
  });

  describe('Move-out with refund', () => {
    it('should handle full workflow: schedule with refundDeposit → submit → approve with refundAmount', async () => {
      const { cuid, admin, approver, lease } = await setupScenario();
      const adminId = admin._id.toString();
      const approverId = approver._id.toString();

      // Move lease end date within 30 days so move-out scheduling is allowed
      await Lease.updateOne(
        { _id: lease._id },
        { $set: { 'duration.endDate': new Date(Date.now() + 14 * 24 * 60 * 60 * 1000) } }
      );

      // Schedule with refundDeposit
      const scheduleResult = await inspectionService.scheduleInspection(cuid, adminId, {
        type: InspectionType.MOVE_OUT,
        leaseId: lease.luid,
        scheduledDate: new Date(Date.now() + 86400000).toISOString(),
        refundDeposit: true,
      });

      expect(scheduleResult.success).toBe(true);
      const iuid = (scheduleResult.data as any).iuid;

      // Verify refundInfo populated from lease security deposit
      let dbDoc = await Inspection.findOne({ iuid });
      expect(dbDoc!.refundInfo).toBeDefined();
      expect(dbDoc!.refundInfo!.amount).toBe(1500); // matches securityDeposit in setupScenario
      expect(dbDoc!.refundInfo!.isRefunded).toBe(false);

      // Update to in_progress
      await inspectionService.updateInspection(cuid, adminId, 'admin', iuid, {
        rooms: makeRooms([ConditionRating.FAIR]),
      });

      // Submit
      await inspectionService.submitInspection(cuid, adminId, 'admin', iuid);

      // Review (SUBMITTED → PENDING_REVIEW)
      await inspectionService.reviewInspection(cuid, iuid, approverId, 'admin', {});

      // Approve with partial refund (PENDING_REVIEW → APPROVED, by a different admin — self-approval guard)
      const refundAmount = 800;
      const approveResult = await inspectionService.approveInspection(
        cuid,
        iuid,
        approverId,
        'admin',
        refundAmount
      );
      expect(approveResult.success).toBe(true);

      dbDoc = await Inspection.findOne({ iuid });
      expect(dbDoc!.status).toBe(InspectionStatus.APPROVED);
      expect(dbDoc!.refundInfo!.proposedRefund).toBe(refundAmount);
      // Flips to true only once the deposit refund actually succeeds (PAYMENT_REFUNDED)
      expect(dbDoc!.refundInfo!.isRefunded).toBe(false);
    });

    it('caps the refund at the paid deposit record (security + pet) of the original lease for a renewal', async () => {
      const { cuid, admin, lease, tenant } = await setupScenario();

      // Renewal of `lease` — the deposit record stays on the original lease (carried forward)
      const renewal = await Lease.create({
        ...(await Lease.findById(lease._id).lean()),
        _id: undefined,
        luid: `lease-${faker.string.alphanumeric(12)}`,
        leaseNumber: undefined,
        previousLeaseId: lease._id,
        duration: {
          startDate: new Date(Date.now() - 300 * 24 * 60 * 60 * 1000),
          endDate: new Date(Date.now() + 14 * 24 * 60 * 60 * 1000),
        },
      } as any);
      await Lease.updateOne({ _id: lease._id }, { $set: { status: LeaseStatus.COMPLETED } });

      await Payment.create({
        cuid,
        pytuid: `PY-${faker.string.alphanumeric(8)}`,
        invoiceNumber: `INV-${faker.string.alphanumeric(8)}`,
        paymentType: PaymentRecordType.SECURITY_DEPOSIT,
        paymentMethod: PaymentMethod.ONLINE,
        status: PaymentRecordStatus.PAID,
        baseAmount: 2000, // 1500 security + 500 pet deposit
        processingFee: 0,
        applicationFee: 0,
        platformRevenue: 0,
        currency: 'CAD',
        lease: lease._id,
        tenant: tenant._id,
        dueDate: new Date(),
        isManualEntry: false,
      } as any);

      const result = await inspectionService.scheduleInspection(cuid, admin._id.toString(), {
        type: InspectionType.MOVE_OUT,
        leaseId: renewal.luid,
        scheduledDate: new Date(Date.now() + 86400000).toISOString(),
        refundDeposit: true,
      });

      const dbDoc = await Inspection.findOne({ iuid: (result.data as any).iuid });
      expect(dbDoc!.refundInfo!.amount).toBe(2000);
      expect(dbDoc!.refundInfo!.currency).toBe('CAD');
    });
  });

  describe('Rejection + revision (move-in)', () => {
    it('should allow: submit → reject → update (clears rejection, back to in_progress) → resubmit', async () => {
      const { cuid, admin, approver, lease } = await setupScenario();
      const adminId = admin._id.toString();
      const approverId = approver._id.toString();

      // Schedule + update to in_progress + submit
      const scheduleResult = await inspectionService.scheduleInspection(cuid, adminId, {
        type: InspectionType.MOVE_IN,
        leaseId: lease.luid,
        scheduledDate: new Date(Date.now() + 86400000).toISOString(),
      });
      const iuid = (scheduleResult.data as any).iuid;

      await inspectionService.updateInspection(cuid, adminId, 'admin', iuid, {
        rooms: makeRooms([ConditionRating.POOR]),
      });
      await inspectionService.submitInspection(cuid, adminId, 'admin', iuid);

      // Reject (by a different admin — self-approval guard)
      const rejectResult = await inspectionService.rejectInspection(
        cuid,
        iuid,
        approverId,
        'admin',
        {
          text: 'Photos are blurry, please retake',
        }
      );
      expect(rejectResult.success).toBe(true);
      expect(rejectResult.message).toContain('revised and resubmitted');

      let dbDoc = await Inspection.findOne({ iuid });
      expect(dbDoc!.status).toBe(InspectionStatus.REJECTED);
      expect(dbDoc!.rejectionReason?.text).toBe('Photos are blurry, please retake');

      // Update (revision) — should go back to in_progress, clear rejection
      await inspectionService.updateInspection(cuid, adminId, 'admin', iuid, {
        rooms: makeRooms([ConditionRating.GOOD, ConditionRating.GOOD]),
      });

      dbDoc = await Inspection.findOne({ iuid });
      expect(dbDoc!.status).toBe(InspectionStatus.IN_PROGRESS);
      expect(dbDoc!.rejectionReason?.text).toBeFalsy();

      // Resubmit
      const resubmitResult = await inspectionService.submitInspection(cuid, adminId, 'admin', iuid);
      expect(resubmitResult.success).toBe(true);

      dbDoc = await Inspection.findOne({ iuid });
      expect(dbDoc!.status).toBe(InspectionStatus.SUBMITTED);
    });
  });

  describe('Dispute flow', () => {
    it('should complete: submit → dispute → approve with disputeNotes persisted', async () => {
      const { cuid, admin, approver, tenant, lease } = await setupScenario();
      const adminId = admin._id.toString();
      const approverId = approver._id.toString();
      const tenantId = tenant._id.toString();

      // Schedule + update + submit
      const scheduleResult = await inspectionService.scheduleInspection(cuid, adminId, {
        type: InspectionType.MOVE_IN,
        leaseId: lease.luid,
        scheduledDate: new Date(Date.now() + 86400000).toISOString(),
      });
      const iuid = (scheduleResult.data as any).iuid;

      await inspectionService.updateInspection(cuid, adminId, 'admin', iuid, {
        rooms: makeRooms([ConditionRating.POOR]),
      });
      await inspectionService.submitInspection(cuid, adminId, 'admin', iuid);

      // Review (SUBMITTED → PENDING_REVIEW) — required before dispute
      await inspectionService.reviewInspection(cuid, iuid, approverId, 'admin', {});

      // Tenant disputes (PENDING_REVIEW → DISPUTED)
      const disputeResult = await inspectionService.disputeInspection(cuid, tenantId, iuid, {
        disputeNotes: { text: 'The kitchen damage was pre-existing' },
      });
      expect(disputeResult.success).toBe(true);

      let dbDoc = await Inspection.findOne({ iuid });
      expect(dbDoc!.status).toBe(InspectionStatus.DISPUTED);
      expect(dbDoc!.disputeNotes?.text).toBe('The kitchen damage was pre-existing');

      // Approver approves the disputed inspection (different admin — self-approval guard)
      const approveResult = await inspectionService.approveInspection(
        cuid,
        iuid,
        approverId,
        'admin'
      );
      expect(approveResult.success).toBe(true);

      dbDoc = await Inspection.findOne({ iuid });
      expect(dbDoc!.status).toBe(InspectionStatus.APPROVED);
      // disputeNotes should still be persisted
      expect(dbDoc!.disputeNotes?.text).toBe('The kitchen damage was pre-existing');
    });
  });

  describe('Tenant scoping with real DB', () => {
    it('should return not-found when wrong tenant queries (query-level filter)', async () => {
      const { cuid, admin, tenant, lease } = await setupScenario();
      const adminId = admin._id.toString();
      const tenantId = tenant._id.toString();

      // Create a second tenant in the same client
      const otherTenant = await createTestUser(cuid, { roles: [ROLES.TENANT] });
      const otherTenantId = otherTenant._id.toString();

      // Schedule inspection for the first tenant
      const scheduleResult = await inspectionService.scheduleInspection(cuid, adminId, {
        type: InspectionType.MOVE_IN,
        leaseId: lease.luid,
        scheduledDate: new Date(Date.now() + 86400000).toISOString(),
      });
      const iuid = (scheduleResult.data as any).iuid;

      // Wrong tenant tries to GET → not found (query-level filter prevents data from loading)
      await expect(
        inspectionService.getInspection(cuid, otherTenantId, 'tenant', iuid)
      ).rejects.toThrow(/not found/i);

      // Correct tenant can GET
      const result = await inspectionService.getInspection(cuid, tenantId, 'tenant', iuid);
      expect(result.success).toBe(true);
      expect((result.data as any).iuid).toBe(iuid);

      // Admin can access any inspection without tenant filter
      const adminResult = await inspectionService.getInspection(cuid, adminId, 'admin', iuid);
      expect(adminResult.success).toBe(true);
      expect((adminResult.data as any).iuid).toBe(iuid);
    });
  });

  describe('Duplicate inspection guard', () => {
    it('should reject scheduling a second move-in inspection for the same lease', async () => {
      const { cuid, admin, lease } = await setupScenario();
      const adminId = admin._id.toString();

      // First schedule succeeds
      await inspectionService.scheduleInspection(cuid, adminId, {
        type: InspectionType.MOVE_IN,
        leaseId: lease.luid,
        scheduledDate: new Date(Date.now() + 86400000).toISOString(),
      });

      // Second schedule of same type for same lease should fail
      await expect(
        inspectionService.scheduleInspection(cuid, adminId, {
          type: InspectionType.MOVE_IN,
          leaseId: lease.luid,
          scheduledDate: new Date(Date.now() + 172800000).toISOString(),
        })
      ).rejects.toThrow(/move-in inspection already exists for this lease/);
    });

    it('should allow scheduling a move-out after a move-in exists', async () => {
      const { cuid, admin, lease } = await setupScenario();
      const adminId = admin._id.toString();

      // Schedule move-in first (while end date is far away)
      await inspectionService.scheduleInspection(cuid, adminId, {
        type: InspectionType.MOVE_IN,
        leaseId: lease.luid,
        scheduledDate: new Date(Date.now() + 86400000).toISOString(),
      });

      // Now move lease end date within 30 days so move-out scheduling is allowed
      await Lease.updateOne(
        { _id: lease._id },
        { $set: { 'duration.endDate': new Date(Date.now() + 14 * 24 * 60 * 60 * 1000) } }
      );

      // Schedule move-out — different type, should succeed
      const result = await inspectionService.scheduleInspection(cuid, adminId, {
        type: InspectionType.MOVE_OUT,
        leaseId: lease.luid,
        scheduledDate: new Date(Date.now() + 172800000).toISOString(),
      });

      expect(result.success).toBe(true);
    });
  });

  describe('Room media on update', () => {
    const storedMedia = (key: string) => ({
      key,
      url: `https://bucket.s3.amazonaws.com/${key}`,
      status: 'active',
      filename: `${key}.jpg`,
      uploadedAt: new Date(),
    });

    const scheduleWithRoomMedia = async () => {
      const { cuid, admin, lease } = await setupScenario();
      const adminId = admin._id.toString();
      const scheduled = await inspectionService.scheduleInspection(cuid, adminId, {
        type: InspectionType.MOVE_IN,
        leaseId: lease.luid,
        scheduledDate: new Date(Date.now() + 86400000).toISOString(),
      });
      const iuid = (scheduled.data as any).iuid;
      await Inspection.updateOne(
        { iuid },
        {
          $set: {
            'rooms.0.media': [
              storedMedia('room0-a'),
              storedMedia('room0-b'),
              storedMedia('room0-c'),
            ],
            'rooms.1.media': [storedMedia('room1-a')],
          },
        }
      );
      const stored = await Inspection.findOne({ iuid }).lean();
      const echoRooms = () =>
        (stored!.rooms as any[]).map((room) => ({
          name: room.name,
          condition: room.condition,
          items: room.items,
          media: room.media.map((m: any) => ({
            key: m.key,
            url: `${m.url}?X-Amz-Signature=signed`,
            status: m.status,
            filename: m.filename,
          })),
        }));
      return { cuid, adminId, iuid, echoRooms };
    };

    const deletedKeys = () =>
      mockEventEmitter.emit.mock.calls
        .filter(([event]: any[]) => event === EventTypes.DELETE_REMOTE_ASSET)
        .flatMap(([, keys]: any[]) => keys);

    it('keeps saved room photos on a draft save and stores the original (unsigned) URLs', async () => {
      const { cuid, adminId, iuid, echoRooms } = await scheduleWithRoomMedia();

      await inspectionService.updateInspection(cuid, adminId, 'admin', iuid, {
        rooms: echoRooms(),
      });

      const doc = await Inspection.findOne({ iuid }).lean();
      expect(doc!.rooms[0].media.map((m: any) => m.key)).toEqual(['room0-a', 'room0-b', 'room0-c']);
      expect(doc!.rooms[0].media[0].url).toBe('https://bucket.s3.amazonaws.com/room0-a');
      expect(doc!.rooms[1].media.map((m: any) => m.key)).toEqual(['room1-a']);
      expect(deletedKeys()).toEqual([]);
    });

    it('ignores media keys that are not already stored on the inspection', async () => {
      const { cuid, adminId, iuid, echoRooms } = await scheduleWithRoomMedia();
      const rooms = echoRooms();
      rooms[0].media.push({
        key: 'other-client/secret.pdf',
        url: 'https://bucket.s3.amazonaws.com/other-client/secret.pdf',
        status: 'active',
        filename: 'secret.pdf',
      });

      await inspectionService.updateInspection(cuid, adminId, 'admin', iuid, {
        rooms,
        mediaToRemove: [{ roomIndex: 0, mediaIndex: 3 }],
      });

      const doc = await Inspection.findOne({ iuid }).lean();
      const storedKeys = doc!.rooms.flatMap((r: any) => r.media.map((m: any) => m.key));
      expect(storedKeys).not.toContain('other-client/secret.pdf');
      expect(deletedKeys()).toEqual([]);
    });

    it('removes exactly the photos the UI removed, replaying its splice order', async () => {
      const { cuid, adminId, iuid, echoRooms } = await scheduleWithRoomMedia();
      // UI removes index 0 (room0-a), then index 1 of the shifted list (room0-c),
      // and sends rooms with both already spliced out.
      const rooms = echoRooms();
      rooms[0].media = [rooms[0].media[1]];

      await inspectionService.updateInspection(cuid, adminId, 'admin', iuid, {
        rooms,
        mediaToRemove: [
          { roomIndex: 0, mediaIndex: 0 },
          { roomIndex: 0, mediaIndex: 1 },
        ],
      });

      const doc = await Inspection.findOne({ iuid }).lean();
      expect(doc!.rooms[0].media.map((m: any) => m.key)).toEqual(['room0-b']);
      expect(doc!.rooms[1].media.map((m: any) => m.key)).toEqual(['room1-a']);
      expect(deletedKeys()).toEqual(['room0-a', 'room0-c']);
    });

    it('keeps stored photos the payload does not mention (e.g. uploaded after the page loaded)', async () => {
      const { cuid, adminId, iuid, echoRooms } = await scheduleWithRoomMedia();
      const rooms = echoRooms();
      rooms[0].media = [];
      delete (rooms[1] as any).media;

      await inspectionService.updateInspection(cuid, adminId, 'admin', iuid, { rooms });

      const doc = await Inspection.findOne({ iuid }).lean();
      expect(doc!.rooms[0].media.map((m: any) => m.key)).toEqual(['room0-a', 'room0-b', 'room0-c']);
      expect(doc!.rooms[1].media.map((m: any) => m.key)).toEqual(['room1-a']);
      expect(deletedKeys()).toEqual([]);
    });
  });
});
