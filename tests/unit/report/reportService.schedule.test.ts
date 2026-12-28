import { Types } from 'mongoose';
import { NotFoundError } from '@shared/customErrors';
import { ReportService } from '@services/report/report.service';
import {
  ScheduleFrequency,
  REPORT_SECTIONS,
  ReportPeriod,
  ReportStatus,
} from '@interfaces/report.interface';

import {
  mockSubscriptionPlanConfig,
  mockSubscriptionService,
  mockReportScheduleDAO,
  mockSubscriptionDAO,
  createReportService,
  mockEmitterService,
  mockQueueFactory,
  mockPropertyDAO,
  mockReportDAO,
} from './__mocks__';

const CUID = 'TEST_CLIENT_001';
const PID = 'PROPERTYPID1';
const USER_ID = new Types.ObjectId().toString();
const SCHEDULE_ID = new Types.ObjectId().toString();
const REPORT_ID = new Types.ObjectId().toString();
const PROPERTY_ID = new Types.ObjectId().toString();

describe('ReportService — Schedule Management', () => {
  let service: ReportService;

  beforeEach(() => {
    jest.clearAllMocks();
    service = createReportService();
  });

  // ─── upsertSchedule ──────────────────────────────────────────────

  describe('upsertSchedule', () => {
    it('should create a schedule and return scheduleId', async () => {
      mockReportScheduleDAO.upsertSchedule.mockResolvedValue({
        _id: new Types.ObjectId(SCHEDULE_ID),
      });

      const result = await service.upsertSchedule(CUID, USER_ID, {
        frequency: ScheduleFrequency.MONTHLY,
      });

      expect(result.success).toBe(true);
      expect(result.data.scheduleId).toBe(SCHEDULE_ID);
      expect(mockReportScheduleDAO.upsertSchedule).toHaveBeenCalledTimes(1);
    });

    it('should default sections to all when not provided', async () => {
      mockReportScheduleDAO.upsertSchedule.mockResolvedValue({
        _id: new Types.ObjectId(SCHEDULE_ID),
      });

      await service.upsertSchedule(CUID, USER_ID, {
        frequency: ScheduleFrequency.MONTHLY,
      });

      expect(mockReportScheduleDAO.upsertSchedule).toHaveBeenCalledWith(
        CUID,
        expect.objectContaining({
          sections: [...REPORT_SECTIONS],
        })
      );
    });

    it('should compute nextRunAt for monthly schedule', async () => {
      mockReportScheduleDAO.upsertSchedule.mockResolvedValue({
        _id: new Types.ObjectId(SCHEDULE_ID),
      });

      await service.upsertSchedule(CUID, USER_ID, {
        frequency: ScheduleFrequency.MONTHLY,
      });

      const callData = mockReportScheduleDAO.upsertSchedule.mock.calls[0][1];
      const nextRunAt = callData.nextRunAt as Date;
      expect(nextRunAt.getDate()).toBe(1);
      expect(nextRunAt.getHours()).toBe(6);
    });

    it('should compute nextRunAt for quarterly schedule', async () => {
      mockReportScheduleDAO.upsertSchedule.mockResolvedValue({
        _id: new Types.ObjectId(SCHEDULE_ID),
      });

      await service.upsertSchedule(CUID, USER_ID, {
        frequency: ScheduleFrequency.QUARTERLY,
      });

      const callData = mockReportScheduleDAO.upsertSchedule.mock.calls[0][1];
      const nextRunAt = callData.nextRunAt as Date;
      const quarterStartMonths = [0, 3, 6, 9];
      expect(quarterStartMonths).toContain(nextRunAt.getMonth());
      expect(nextRunAt.getDate()).toBe(1);
    });

    it('should reject schedule recipients above the plan email limit', async () => {
      mockSubscriptionPlanConfig.getReportLimits.mockReturnValueOnce({
        maxReportsPerMonth: 10,
        maxReportSections: 9,
        maxReportEmails: 10,
      });
      const recipients = Array.from({ length: 11 }, (_, i) => `user${i}@test.com`);

      await expect(
        service.upsertSchedule(CUID, USER_ID, {
          frequency: ScheduleFrequency.MONTHLY,
          emailRecipients: recipients,
        })
      ).rejects.toThrow('report.errors.tooManyEmailRecipients');
      expect(mockReportScheduleDAO.upsertSchedule).not.toHaveBeenCalled();
    });

    it('should accept 25 schedule recipients on an enterprise-sized plan', async () => {
      mockSubscriptionPlanConfig.getReportLimits.mockReturnValueOnce({
        maxReportsPerMonth: -1,
        maxReportSections: 9,
        maxReportEmails: 25,
      });
      mockReportScheduleDAO.upsertSchedule.mockResolvedValue({
        _id: new Types.ObjectId(SCHEDULE_ID),
      });
      const recipients = Array.from({ length: 25 }, (_, i) => `user${i}@test.com`);

      const result = await service.upsertSchedule(CUID, USER_ID, {
        frequency: ScheduleFrequency.MONTHLY,
        emailRecipients: recipients,
      });

      expect(result.success).toBe(true);
      expect(mockReportScheduleDAO.upsertSchedule).toHaveBeenCalledWith(
        CUID,
        expect.objectContaining({ emailRecipients: recipients })
      );
    });

    it('should use Types.ObjectId for createdBy', async () => {
      mockReportScheduleDAO.upsertSchedule.mockResolvedValue({
        _id: new Types.ObjectId(SCHEDULE_ID),
      });

      await service.upsertSchedule(CUID, USER_ID, {
        frequency: ScheduleFrequency.MONTHLY,
      });

      const callData = mockReportScheduleDAO.upsertSchedule.mock.calls[0][1];
      expect(callData.createdBy).toBeInstanceOf(Types.ObjectId);
    });

    it('should resolve pid to the internal property _id scoped to the client', async () => {
      mockPropertyDAO.findFirst.mockResolvedValueOnce({ _id: new Types.ObjectId(PROPERTY_ID) });
      mockReportScheduleDAO.upsertSchedule.mockResolvedValue({
        _id: new Types.ObjectId(SCHEDULE_ID),
      });

      await service.upsertSchedule(CUID, USER_ID, {
        frequency: ScheduleFrequency.MONTHLY,
        pid: PID,
      });

      expect(mockPropertyDAO.findFirst).toHaveBeenCalledWith({
        pid: PID,
        cuid: CUID,
        deletedAt: null,
      });
      const callData = mockReportScheduleDAO.upsertSchedule.mock.calls[0][1];
      expect(callData.propertyId).toBe(PROPERTY_ID);
      expect(callData).not.toHaveProperty('pid');
    });

    it('should reject an unknown pid without saving the schedule', async () => {
      mockPropertyDAO.findFirst.mockResolvedValueOnce(null);

      await expect(
        service.upsertSchedule(CUID, USER_ID, {
          frequency: ScheduleFrequency.MONTHLY,
          pid: PID,
        })
      ).rejects.toThrow(NotFoundError);
      expect(mockReportScheduleDAO.upsertSchedule).not.toHaveBeenCalled();
    });
  });

  // ─── getSchedule ─────────────────────────────────────────────────

  describe('getSchedule', () => {
    it('should return schedule for client', async () => {
      const schedule = {
        _id: SCHEDULE_ID,
        cuid: CUID,
        frequency: ScheduleFrequency.MONTHLY,
        isActive: true,
      };
      mockReportScheduleDAO.getSchedule.mockResolvedValue(schedule);

      const result = await service.getSchedule(CUID);

      expect(result.success).toBe(true);
      expect(result.data).toEqual({ ...schedule, pid: undefined });
    });

    it('should expose the stored property as pid and hide the internal _id', async () => {
      mockReportScheduleDAO.getSchedule.mockResolvedValue({
        _id: SCHEDULE_ID,
        cuid: CUID,
        frequency: ScheduleFrequency.MONTHLY,
        propertyId: PROPERTY_ID,
        isActive: true,
      });
      mockPropertyDAO.aggregate.mockResolvedValueOnce([
        { _id: new Types.ObjectId(PROPERTY_ID), pid: PID },
      ]);

      const result = await service.getSchedule(CUID);

      expect(result.data?.pid).toBe(PID);
      expect(result.data).not.toHaveProperty('propertyId');
      const [pipeline] = mockPropertyDAO.aggregate.mock.calls[0];
      expect(pipeline[0].$match.cuid).toBe(CUID);
    });

    it('should return null when no schedule exists', async () => {
      mockReportScheduleDAO.getSchedule.mockResolvedValue(null);

      const result = await service.getSchedule(CUID);

      expect(result.success).toBe(true);
      expect(result.data).toBeNull();
    });
  });

  // ─── deactivateSchedule ──────────────────────────────────────────

  describe('deactivateSchedule', () => {
    it('should deactivate schedule', async () => {
      mockReportScheduleDAO.deactivateSchedule.mockResolvedValue({ isActive: false });

      const result = await service.deactivateSchedule(CUID);

      expect(result.success).toBe(true);
      expect(result.data.deactivated).toBe(true);
      expect(mockReportScheduleDAO.deactivateSchedule).toHaveBeenCalledWith(CUID);
    });
  });

  // ─── processScheduledReports (cron) ───────────────────────────────

  describe('processScheduledReports (cron)', () => {
    it('should enqueue reports for due schedules', async () => {
      const schedule = {
        _id: new Types.ObjectId(SCHEDULE_ID),
        cuid: CUID,
        createdBy: new Types.ObjectId(USER_ID),
        frequency: ScheduleFrequency.MONTHLY,
        sections: [...REPORT_SECTIONS],
        emailRecipients: ['pm@test.com'],
        propertyId: PROPERTY_ID,
        isActive: true,
        nextRunAt: new Date('2026-08-01'),
      };
      mockReportScheduleDAO.getDueSchedules.mockResolvedValue([schedule]);
      mockReportDAO.createReport.mockResolvedValue({
        _id: new Types.ObjectId(REPORT_ID),
      });
      const addReportJob = jest.fn().mockResolvedValue({ id: 'job-1' });
      mockQueueFactory.getQueue.mockReturnValue({ addReportJob });

      const cronJobs = service.getCronJobs();
      expect(cronJobs).toHaveLength(2);
      expect(cronJobs[0].name).toBe('report:scheduled-generation');
      expect(cronJobs[1].name).toBe('report:monthly-usage-reset');

      await cronJobs[0].handler();

      expect(mockReportDAO.createReport).toHaveBeenCalledTimes(1);
      expect(mockReportDAO.createReport).toHaveBeenCalledWith(
        expect.objectContaining({
          cuid: CUID,
          status: ReportStatus.PENDING,
          period: ReportPeriod.LAST_30_DAYS,
          scheduledBy: schedule._id,
          propertyId: PROPERTY_ID,
        })
      );
      // Stored schedules keep the internal ref; the worker filters by it directly
      expect(addReportJob).toHaveBeenCalledWith(
        expect.objectContaining({ propertyId: PROPERTY_ID })
      );
      expect(mockPropertyDAO.findFirst).not.toHaveBeenCalled();
      expect(mockQueueFactory.getQueue).toHaveBeenCalledWith('reportQueue');
      expect(mockReportScheduleDAO.advanceNextRunAt).toHaveBeenCalledTimes(1);
    });

    it('rolls back and still advances nextRunAt when job enqueue fails', async () => {
      const schedule = {
        _id: new Types.ObjectId(SCHEDULE_ID),
        cuid: CUID,
        createdBy: new Types.ObjectId(USER_ID),
        frequency: ScheduleFrequency.MONTHLY,
        sections: [...REPORT_SECTIONS],
        emailRecipients: ['pm@test.com'],
        propertyId: PROPERTY_ID,
        isActive: true,
        nextRunAt: new Date('2026-08-01'),
      };
      mockReportScheduleDAO.getDueSchedules.mockResolvedValue([schedule]);
      mockReportDAO.createReport.mockResolvedValue({ _id: new Types.ObjectId(REPORT_ID) });
      const addReportJob = jest.fn().mockRejectedValue(new Error('queue down'));
      mockQueueFactory.getQueue.mockReturnValue({ addReportJob });

      const cronJobs = service.getCronJobs();
      await cronJobs[0].handler();

      // Orphaned PENDING report removed + quota slot refunded
      expect(mockReportDAO.deleteItem).toHaveBeenCalledWith({ _id: expect.anything() });
      expect(mockSubscriptionDAO.incrementUsageCounter).toHaveBeenCalledWith(
        CUID,
        'reportGenerationUsage.countThisPeriod',
        -1
      );
      // Schedule still advances so it does not re-fire the same window next cron
      expect(mockReportScheduleDAO.advanceNextRunAt).toHaveBeenCalledTimes(1);
      // Not counted as an unviewed delivery
      expect(mockReportScheduleDAO.incrementUnviewedCount).not.toHaveBeenCalled();
    });

    it('still advances nextRunAt when the rollback itself fails', async () => {
      mockReportScheduleDAO.getDueSchedules.mockResolvedValue([
        {
          _id: new Types.ObjectId(SCHEDULE_ID),
          cuid: CUID,
          createdBy: new Types.ObjectId(USER_ID),
          frequency: ScheduleFrequency.MONTHLY,
          sections: [...REPORT_SECTIONS],
          emailRecipients: ['pm@test.com'],
          propertyId: PROPERTY_ID,
          isActive: true,
          nextRunAt: new Date('2026-08-01'),
        },
      ]);
      mockReportDAO.createReport.mockResolvedValue({ _id: new Types.ObjectId(REPORT_ID) });
      mockQueueFactory.getQueue.mockReturnValue({
        addReportJob: jest.fn().mockRejectedValue(new Error('queue down')),
      });
      mockReportDAO.deleteItem.mockRejectedValueOnce(new Error('db blip'));
      mockSubscriptionDAO.incrementUsageCounter.mockRejectedValueOnce(new Error('db blip'));

      const cronJobs = service.getCronJobs();
      await cronJobs[0].handler();

      // Without this the schedule would re-create a report on every later cron run
      expect(mockReportScheduleDAO.advanceNextRunAt).toHaveBeenCalledTimes(1);
    });

    it('should use LAST_90_DAYS for quarterly schedules', async () => {
      const schedule = {
        _id: new Types.ObjectId(SCHEDULE_ID),
        cuid: CUID,
        createdBy: new Types.ObjectId(USER_ID),
        frequency: ScheduleFrequency.QUARTERLY,
        sections: [...REPORT_SECTIONS],
        emailRecipients: [],
        isActive: true,
        nextRunAt: new Date('2026-07-01'),
      };
      mockReportScheduleDAO.getDueSchedules.mockResolvedValue([schedule]);
      mockReportDAO.createReport.mockResolvedValue({ _id: new Types.ObjectId() });

      const cronJobs = service.getCronJobs();
      await cronJobs[0].handler();

      expect(mockReportDAO.createReport).toHaveBeenCalledWith(
        expect.objectContaining({
          period: ReportPeriod.LAST_90_DAYS,
        })
      );
    });

    it('should skip and log errors for individual schedule failures', async () => {
      const schedule1 = {
        _id: new Types.ObjectId(),
        cuid: 'CLIENT_A',
        createdBy: new Types.ObjectId(),
        frequency: ScheduleFrequency.MONTHLY,
        sections: [...REPORT_SECTIONS],
        emailRecipients: [],
        isActive: true,
        nextRunAt: new Date(),
      };
      const schedule2 = {
        _id: new Types.ObjectId(),
        cuid: 'CLIENT_B',
        createdBy: new Types.ObjectId(),
        frequency: ScheduleFrequency.MONTHLY,
        sections: [...REPORT_SECTIONS],
        emailRecipients: [],
        isActive: true,
        nextRunAt: new Date(),
      };

      mockReportScheduleDAO.getDueSchedules.mockResolvedValue([schedule1, schedule2]);
      mockReportDAO.createReport
        .mockRejectedValueOnce(new Error('DB error'))
        .mockResolvedValueOnce({ _id: new Types.ObjectId() });

      const cronJobs = service.getCronJobs();
      await cronJobs[0].handler();

      expect(mockReportDAO.createReport).toHaveBeenCalledTimes(2);
      expect(mockQueueFactory.getQueue).toHaveBeenCalledWith('reportQueue');
    });

    it('should do nothing when no schedules are due', async () => {
      mockReportScheduleDAO.getDueSchedules.mockResolvedValue([]);

      const cronJobs = service.getCronJobs();
      await cronJobs[0].handler();

      expect(mockReportDAO.createReport).not.toHaveBeenCalled();
      expect(mockQueueFactory.getQueue).not.toHaveBeenCalled();
    });

    // ─── Guard: Orphan cleanup ────────────────────────────────────

    it('should deactivate schedule when subscription is missing', async () => {
      const schedule = {
        _id: new Types.ObjectId(),
        cuid: 'ORPHAN_CLIENT',
        createdBy: new Types.ObjectId(),
        frequency: ScheduleFrequency.MONTHLY,
        sections: [...REPORT_SECTIONS],
        emailRecipients: [],
        isActive: true,
        consecutiveUnviewedCount: 0,
        nextRunAt: new Date(),
      };
      mockReportScheduleDAO.getDueSchedules.mockResolvedValue([schedule]);
      mockSubscriptionDAO.findFirst.mockResolvedValueOnce(null);

      const cronJobs = service.getCronJobs();
      await cronJobs[0].handler();

      expect(mockReportScheduleDAO.deactivateSchedule).toHaveBeenCalledWith(
        'ORPHAN_CLIENT',
        'orphaned'
      );
      expect(mockReportDAO.createReport).not.toHaveBeenCalled();
    });

    it('should deactivate schedule when subscription is inactive', async () => {
      const schedule = {
        _id: new Types.ObjectId(),
        cuid: 'INACTIVE_CLIENT',
        createdBy: new Types.ObjectId(),
        frequency: ScheduleFrequency.MONTHLY,
        sections: [...REPORT_SECTIONS],
        emailRecipients: [],
        isActive: true,
        consecutiveUnviewedCount: 0,
        nextRunAt: new Date(),
      };
      mockReportScheduleDAO.getDueSchedules.mockResolvedValue([schedule]);
      mockSubscriptionDAO.findFirst.mockResolvedValueOnce({
        planName: 'portfolio',
        status: 'inactive',
      });

      const cronJobs = service.getCronJobs();
      await cronJobs[0].handler();

      expect(mockReportScheduleDAO.deactivateSchedule).toHaveBeenCalledWith(
        'INACTIVE_CLIENT',
        'orphaned'
      );
      expect(mockReportDAO.createReport).not.toHaveBeenCalled();
    });

    // ─── Guard: Feature check ─────────────────────────────────────

    it('should deactivate schedule when plan lacks reportingAnalytics', async () => {
      const schedule = {
        _id: new Types.ObjectId(),
        cuid: 'DOWNGRADED_CLIENT',
        createdBy: new Types.ObjectId(),
        frequency: ScheduleFrequency.MONTHLY,
        sections: [...REPORT_SECTIONS],
        emailRecipients: [],
        isActive: true,
        consecutiveUnviewedCount: 0,
        nextRunAt: new Date(),
      };
      mockReportScheduleDAO.getDueSchedules.mockResolvedValue([schedule]);
      mockSubscriptionDAO.findFirst.mockResolvedValueOnce({
        planName: 'essential',
        status: 'active',
      });
      mockSubscriptionService.getSubscriptionEntitlements.mockResolvedValueOnce({
        success: true,
        data: { entitlements: { reportingAnalytics: false } },
      });

      const cronJobs = service.getCronJobs();
      await cronJobs[0].handler();

      expect(mockReportScheduleDAO.deactivateSchedule).toHaveBeenCalledWith(
        'DOWNGRADED_CLIENT',
        'plan_downgraded'
      );
      expect(mockSubscriptionService.getSubscriptionEntitlements).toHaveBeenCalledWith(
        'DOWNGRADED_CLIENT'
      );
      expect(mockReportDAO.createReport).not.toHaveBeenCalled();
    });

    // ─── Guard: Quota ─────────────────────────────────────────────

    it('should skip when monthly quota is reached', async () => {
      const schedule = {
        _id: new Types.ObjectId(),
        cuid: CUID,
        createdBy: new Types.ObjectId(),
        frequency: ScheduleFrequency.MONTHLY,
        sections: [...REPORT_SECTIONS],
        emailRecipients: [],
        isActive: true,
        consecutiveUnviewedCount: 0,
        nextRunAt: new Date(),
      };
      mockReportScheduleDAO.getDueSchedules.mockResolvedValue([schedule]);
      mockSubscriptionDAO.incrementUsageCounterIfUnder.mockResolvedValueOnce(null);

      const cronJobs = service.getCronJobs();
      await cronJobs[0].handler();

      expect(mockReportDAO.createReport).not.toHaveBeenCalled();
      // Should NOT deactivate — quota resets next billing cycle
      expect(mockReportScheduleDAO.deactivateSchedule).not.toHaveBeenCalled();
    });

    // ─── Guard: Unviewed ──────────────────────────────────────────

    it('should pause schedule after 3 consecutive unviewed reports', async () => {
      const schedule = {
        _id: new Types.ObjectId(),
        cuid: 'STALE_CLIENT',
        createdBy: new Types.ObjectId(),
        frequency: ScheduleFrequency.MONTHLY,
        sections: [...REPORT_SECTIONS],
        emailRecipients: [],
        isActive: true,
        consecutiveUnviewedCount: 3,
        nextRunAt: new Date(),
      };
      mockReportScheduleDAO.getDueSchedules.mockResolvedValue([schedule]);

      const cronJobs = service.getCronJobs();
      await cronJobs[0].handler();

      expect(mockReportScheduleDAO.deactivateSchedule).toHaveBeenCalledWith(
        'STALE_CLIENT',
        'unviewed_reports'
      );
      expect(mockReportDAO.createReport).not.toHaveBeenCalled();
    });

    it('should increment unviewed count after enqueuing scheduled report', async () => {
      const schedule = {
        _id: new Types.ObjectId(SCHEDULE_ID),
        cuid: CUID,
        createdBy: new Types.ObjectId(USER_ID),
        frequency: ScheduleFrequency.MONTHLY,
        sections: [...REPORT_SECTIONS],
        emailRecipients: [],
        isActive: true,
        consecutiveUnviewedCount: 1,
        nextRunAt: new Date(),
      };
      mockReportScheduleDAO.getDueSchedules.mockResolvedValue([schedule]);
      mockReportDAO.createReport.mockResolvedValue({ _id: new Types.ObjectId() });
      mockQueueFactory.getQueue.mockReturnValue({
        addReportJob: jest.fn().mockResolvedValue({ id: 'job-1' }),
      });

      const cronJobs = service.getCronJobs();
      await cronJobs[0].handler();

      expect(mockReportScheduleDAO.incrementUnviewedCount).toHaveBeenCalledWith(CUID);
    });

    it('should allow schedule with unviewed count under threshold', async () => {
      const schedule = {
        _id: new Types.ObjectId(SCHEDULE_ID),
        cuid: CUID,
        createdBy: new Types.ObjectId(USER_ID),
        frequency: ScheduleFrequency.MONTHLY,
        sections: [...REPORT_SECTIONS],
        emailRecipients: [],
        isActive: true,
        consecutiveUnviewedCount: 2,
        nextRunAt: new Date(),
      };
      mockReportScheduleDAO.getDueSchedules.mockResolvedValue([schedule]);
      mockReportDAO.createReport.mockResolvedValue({ _id: new Types.ObjectId() });
      mockQueueFactory.getQueue.mockReturnValue({
        addReportJob: jest.fn().mockResolvedValue({ id: 'job-1' }),
      });

      const cronJobs = service.getCronJobs();
      await cronJobs[0].handler();

      expect(mockReportDAO.createReport).toHaveBeenCalledTimes(1);
      expect(mockReportScheduleDAO.deactivateSchedule).not.toHaveBeenCalled();
    });
  });

  // ─── PLAN_DOWNGRADED event listener ─────────────────────────────

  describe('PLAN_DOWNGRADED event handler', () => {
    it('should register listener for PLAN_DOWNGRADED on construction', () => {
      expect(mockEmitterService.on).toHaveBeenCalledWith('plan:downgraded', expect.any(Function));
    });

    it('should deactivate schedule when reportingAnalytics is disabled', async () => {
      // Extract the registered handler
      const onCall = mockEmitterService.on.mock.calls.find(
        (call: any[]) => call[0] === 'plan:downgraded'
      );
      expect(onCall).toBeDefined();
      const handler = onCall![1];

      mockReportScheduleDAO.deactivateSchedule.mockResolvedValue({});

      await handler({
        cuid: CUID,
        fromPlan: 'portfolio',
        toPlan: 'growth',
        disabledFeatures: ['reportingAnalytics'],
      });

      // Wait for the promise chain to resolve
      await new Promise((r) => setTimeout(r, 10));

      expect(mockReportScheduleDAO.deactivateSchedule).toHaveBeenCalledWith(CUID);
    });

    it('should NOT deactivate schedule for unrelated feature downgrades', async () => {
      const onCall = mockEmitterService.on.mock.calls.find(
        (call: any[]) => call[0] === 'plan:downgraded'
      );
      const handler = onCall![1];

      handler({
        cuid: CUID,
        fromPlan: 'portfolio',
        toPlan: 'growth',
        disabledFeatures: ['smsService'],
      });

      await new Promise((r) => setTimeout(r, 10));

      expect(mockReportScheduleDAO.deactivateSchedule).not.toHaveBeenCalled();
    });
  });
});
