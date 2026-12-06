import dayjs from 'dayjs';
import Logger from 'bunyan';
import { UserDAO } from '@dao/userDAO';
import { LeaseDAO } from '@dao/leaseDAO';
import { ClientDAO } from '@dao/clientDAO';
import { createLogger } from '@utils/index';
import { MetricsDAO } from '@dao/metricsDAO';
import { PaymentDAO } from '@dao/paymentDAO';
import { ExpenseDAO } from '@dao/expenseDAO';
import { RedisService } from '@database/index';
import { PropertyDAO } from '@dao/propertyDAO';
import { InspectionDAO } from '@dao/inspectionDAO';
import { calcPercentChange } from '@utils/math.utils';
import { PropertyUnitDAO } from '@dao/propertyUnitDAO';
import { SSEService } from '@services/sse/sse.service';
import { EventTypes } from '@interfaces/events.interface';
import { EventEmitterService } from '@services/eventEmitter';
import { MaintenanceRequestDAO } from '@dao/maintenanceRequestDAO';
import { ICronProvider, ICronJob } from '@interfaces/cron.interface';
import { LeaseESignatureCompletedPayload } from '@interfaces/lease.interface';
import {
  IMetricsSnapshot,
  IDashboardStats,
  IMetricsDelta,
  ITrendResult,
  MetricType,
} from '@interfaces/metrics.interface';
import {
  MaintenanceRequestCancelledPayload,
  MaintenanceRequestCompletedPayload,
  MaintenanceRequestCreatedPayload,
  InspectionScheduledPayload,
  InspectionSubmittedPayload,
  InspectionCancelledPayload,
  InspectionApprovedPayload,
  InspectionRejectedPayload,
  InspectionDisputedPayload,
  PaymentSucceededPayload,
  PaymentRefundedPayload,
  PaymentOverduePayload,
  UnitChangedPayload,
} from '@interfaces/events.interface';

interface IConstructor {
  maintenanceRequestDAO: MaintenanceRequestDAO;
  emitterService: EventEmitterService;
  propertyUnitDAO: PropertyUnitDAO;
  inspectionDAO: InspectionDAO;
  redisService: RedisService;
  propertyDAO: PropertyDAO;
  metricsDAO: MetricsDAO;
  paymentDAO: PaymentDAO;
  sseService: SSEService;
  expenseDAO: ExpenseDAO;
  clientDAO: ClientDAO;
  leaseDAO: LeaseDAO;
  userDAO: UserDAO;
}

// Dashboard stats are cached per client and deleted whenever an event changes them, so the
// TTL is only a safety net for a change that doesn't emit an event (same as the UI's poll).
const DASHBOARD_CACHE_KEY = (cuid: string) => `dashboard:stats:${cuid}`;
const DASHBOARD_CACHE_TTL_SECONDS = 5 * 60;

// Events that change dashboard counts but have no live update of their own
const DASHBOARD_CACHE_CLEAR_EVENTS = [
  EventTypes.LEASE_TERMINATED,
  EventTypes.LEASE_EXPIRED,
  EventTypes.LEASE_RENEWED,
  EventTypes.UNIT_CREATED,
  EventTypes.UNIT_BATCH_CREATED,
  EventTypes.UNIT_ARCHIVED,
  EventTypes.UNIT_UNARCHIVED,
  EventTypes.INVITATION_ACCEPTED,
  EventTypes.USER_DISCONNECTED,
  EventTypes.USER_ARCHIVED,
  EventTypes.PAYMENT_CANCELLED,
  EventTypes.PAYMENT_FAILED,
] as const;

export class MetricsService implements ICronProvider {
  private readonly log: Logger;
  private readonly metricsDAO: MetricsDAO;
  private readonly leaseDAO: LeaseDAO;
  private readonly paymentDAO: PaymentDAO;
  private readonly userDAO: UserDAO;
  private readonly clientDAO: ClientDAO;
  private readonly propertyDAO: PropertyDAO;
  private readonly propertyUnitDAO: PropertyUnitDAO;
  private readonly maintenanceRequestDAO: MaintenanceRequestDAO;
  private readonly inspectionDAO: InspectionDAO;
  private readonly expenseDAO: ExpenseDAO;
  private readonly emitterService: EventEmitterService;
  private readonly sseService: SSEService;
  private readonly redisService: RedisService;

  // Stable bound handlers — prevents listener accumulation on hot reloads
  private readonly onPaymentSucceeded = this.handlePaymentSucceeded.bind(this);
  private readonly onPaymentOverdue = this.handlePaymentOverdue.bind(this);
  private readonly onPaymentRefunded = this.handlePaymentRefunded.bind(this);
  private readonly onMaintenanceCreated = this.handleMaintenanceCreated.bind(this);
  private readonly onMaintenanceCompleted = this.handleMaintenanceCompleted.bind(this);
  private readonly onMaintenanceCancelled = this.handleMaintenanceCancelled.bind(this);
  private readonly onUnitStatusChanged = this.handleUnitStatusChanged.bind(this);
  private readonly onLeaseEsigCompleted = this.handleLeaseEsigCompleted.bind(this);
  private readonly onInspectionScheduled = this.handleInspectionScheduled.bind(this);
  private readonly onInspectionSubmitted = this.handleInspectionSubmitted.bind(this);
  private readonly onInspectionApproved = this.handleInspectionApproved.bind(this);
  private readonly onInspectionRejected = this.handleInspectionRejected.bind(this);
  private readonly onInspectionDisputed = this.handleInspectionDisputed.bind(this);
  private readonly onInspectionCancelled = this.handleInspectionCancelled.bind(this);
  private readonly onExpenseChanged = this.handleExpenseChanged.bind(this);
  private readonly onUserSignup = this.handleUserSignup.bind(this);
  private readonly onDashboardCountChanged = (payload: { cuid?: string }) =>
    payload?.cuid ? this.clearDashboardCache(payload.cuid) : undefined;

  constructor(deps: IConstructor) {
    this.log = createLogger('MetricsService');
    this.metricsDAO = deps.metricsDAO;
    this.leaseDAO = deps.leaseDAO;
    this.paymentDAO = deps.paymentDAO;
    this.userDAO = deps.userDAO;
    this.clientDAO = deps.clientDAO;
    this.propertyDAO = deps.propertyDAO;
    this.propertyUnitDAO = deps.propertyUnitDAO;
    this.maintenanceRequestDAO = deps.maintenanceRequestDAO;
    this.inspectionDAO = deps.inspectionDAO;
    this.expenseDAO = deps.expenseDAO;
    this.emitterService = deps.emitterService;
    this.sseService = deps.sseService;
    this.redisService = deps.redisService;
  }

  registerEventListeners(): void {
    this.emitterService.on(EventTypes.PAYMENT_SUCCEEDED, this.onPaymentSucceeded);
    this.emitterService.on(EventTypes.PAYMENT_OVERDUE, this.onPaymentOverdue);
    this.emitterService.on(EventTypes.PAYMENT_REFUNDED, this.onPaymentRefunded);
    this.emitterService.on(EventTypes.MAINTENANCE_REQUEST_CREATED, this.onMaintenanceCreated);
    this.emitterService.on(EventTypes.MAINTENANCE_REQUEST_COMPLETED, this.onMaintenanceCompleted);
    this.emitterService.on(EventTypes.MAINTENANCE_REQUEST_CANCELLED, this.onMaintenanceCancelled);
    this.emitterService.on(EventTypes.UNIT_STATUS_CHANGED, this.onUnitStatusChanged);
    this.emitterService.on(EventTypes.LEASE_ESIGNATURE_COMPLETED, this.onLeaseEsigCompleted);
    this.emitterService.on(EventTypes.INSPECTION_SCHEDULED, this.onInspectionScheduled);
    this.emitterService.on(EventTypes.INSPECTION_SUBMITTED, this.onInspectionSubmitted);
    this.emitterService.on(EventTypes.INSPECTION_APPROVED, this.onInspectionApproved);
    this.emitterService.on(EventTypes.INSPECTION_REJECTED, this.onInspectionRejected);
    this.emitterService.on(EventTypes.INSPECTION_DISPUTED, this.onInspectionDisputed);
    this.emitterService.on(EventTypes.INSPECTION_CANCELLED, this.onInspectionCancelled);
    this.emitterService.on(EventTypes.EXPENSE_CREATED, this.onExpenseChanged);
    this.emitterService.on(EventTypes.EXPENSE_UPDATED, this.onExpenseChanged);
    this.emitterService.on(EventTypes.EXPENSE_DELETED, this.onExpenseChanged);
    this.emitterService.on(EventTypes.USER_SIGNUP_INITIATED, this.onUserSignup);
    for (const event of DASHBOARD_CACHE_CLEAR_EVENTS) {
      this.emitterService.on(event, this.onDashboardCountChanged);
    }
  }

  getCronJobs(): ICronJob[] {
    return [
      {
        name: 'metrics:daily-snapshot',
        schedule: '0 4 * * *', // 4:00 AM UTC — end of overnight batch, captures all changes
        handler: this.captureAllSnapshots.bind(this),
        service: 'MetricsService',
        enabled: true,
        description: 'Capture daily metrics snapshots for all active clients',
        timeout: 600_000,
      },
    ];
  }

  async captureAllSnapshots(): Promise<void> {
    this.log.info('Starting daily metrics snapshot capture');
    const cuids = await this.clientDAO.getActiveCuids();
    this.log.info(`Capturing snapshots for ${cuids.length} clients`);

    for (const cuid of cuids) {
      try {
        await Promise.all([
          this.captureLeaseSnapshot(cuid),
          this.capturePropertySnapshot(cuid),
          this.capturePaymentSnapshot(cuid),
          this.captureUserSnapshot(cuid),
          this.captureMaintenanceSnapshot(cuid),
          this.captureInspectionSnapshot(cuid),
        ]);
      } catch (err) {
        this.log.error({ err, cuid }, 'Failed to capture snapshot for client');
      }
    }

    this.log.info('Daily metrics snapshot capture complete');
  }

  private async pushDelta(cuid: string, delta: Omit<IMetricsDelta, 'cuid'>): Promise<void> {
    // Cleared before the live update goes out, so the refetch it triggers is never stale
    await this.clearDashboardCache(cuid);
    try {
      await this.sseService.broadcastToClient(cuid, { cuid, ...delta }, 'metrics:update');
    } catch (err) {
      // SSE broadcast errors are non-fatal — the client will re-fetch on next poll
      this.log.warn({ err, cuid, deltaType: delta.type }, 'metrics SSE broadcast failed');
    }
  }

  private async handlePaymentSucceeded(payload: PaymentSucceededPayload): Promise<void> {
    if (!payload?.cuid) return;
    // Revenue is now per-currency — push invalidate so clients re-fetch the full breakdown
    await this.pushDelta(payload.cuid, { type: 'metrics:invalidate' });
  }

  private async handlePaymentOverdue(payload: PaymentOverduePayload): Promise<void> {
    if (!payload?.cuid) return;
    await this.pushDelta(payload.cuid, {
      type: 'metrics:delta',
      payments: { overdueCount: 1 },
    });
  }

  private async handlePaymentRefunded(payload: PaymentRefundedPayload): Promise<void> {
    // Can't reliably determine which month the original payment belonged to — invalidate
    if (!payload?.cuid) return;
    await this.pushDelta(payload.cuid, { type: 'metrics:invalidate' });
  }

  private async handleMaintenanceCreated(payload: MaintenanceRequestCreatedPayload): Promise<void> {
    if (!payload?.cuid) return;
    await this.pushDelta(payload.cuid, {
      type: 'metrics:delta',
      maintenance: {
        open: 1,
        byPriority: { [payload.priority]: 1 },
        byCategory: { [payload.category]: 1 },
      },
    });
  }

  private async handleMaintenanceCompleted(
    payload: MaintenanceRequestCompletedPayload
  ): Promise<void> {
    // Previous status unknown — full invalidation is safest
    if (!payload?.cuid) return;
    await this.pushDelta(payload.cuid, { type: 'metrics:invalidate' });
  }

  private async handleMaintenanceCancelled(
    payload: MaintenanceRequestCancelledPayload
  ): Promise<void> {
    // Previous status unknown — full invalidation is safest
    if (!payload?.cuid) return;
    await this.pushDelta(payload.cuid, { type: 'metrics:invalidate' });
  }

  private async handleUnitStatusChanged(payload: UnitChangedPayload): Promise<void> {
    if (!payload?.cuid || !payload.previousStatus || !payload.newStatus) return;

    const delta: IMetricsDelta['properties'] = {};
    const OCCUPIED = 'occupied';
    const AVAILABLE = 'available';

    if (payload.newStatus === OCCUPIED && payload.previousStatus !== OCCUPIED) {
      delta.occupied = 1;
      if (payload.previousStatus === AVAILABLE) delta.vacant = -1;
    } else if (payload.previousStatus === OCCUPIED && payload.newStatus !== OCCUPIED) {
      delta.occupied = -1;
      if (payload.newStatus === AVAILABLE) delta.vacant = 1;
    } else if (payload.newStatus === AVAILABLE && payload.previousStatus !== AVAILABLE) {
      delta.vacant = 1;
    } else if (payload.previousStatus === AVAILABLE && payload.newStatus !== AVAILABLE) {
      delta.vacant = -1;
    }

    if (Object.keys(delta).length === 0) return;
    await this.pushDelta(payload.cuid, { type: 'metrics:delta', properties: delta });
  }

  private async handleLeaseEsigCompleted(payload: LeaseESignatureCompletedPayload): Promise<void> {
    if (!payload?.cuid) return;
    await this.pushDelta(payload.cuid, {
      type: 'metrics:delta',
      leases: { active: 1 },
    });
  }

  private async handleInspectionScheduled(payload: InspectionScheduledPayload): Promise<void> {
    if (!payload?.cuid) return;
    await this.pushDelta(payload.cuid, {
      type: 'metrics:delta',
      inspections: { scheduled: 1 },
    });
  }

  private async handleInspectionSubmitted(payload: InspectionSubmittedPayload): Promise<void> {
    if (!payload?.cuid) return;
    await this.pushDelta(payload.cuid, { type: 'metrics:invalidate' });
  }

  private async handleInspectionApproved(payload: InspectionApprovedPayload): Promise<void> {
    if (!payload?.cuid) return;
    await this.pushDelta(payload.cuid, { type: 'metrics:invalidate' });
  }

  private async handleInspectionRejected(payload: InspectionRejectedPayload): Promise<void> {
    if (!payload?.cuid) return;
    await this.pushDelta(payload.cuid, { type: 'metrics:invalidate' });
  }

  private async handleInspectionDisputed(payload: InspectionDisputedPayload): Promise<void> {
    if (!payload?.cuid) return;
    await this.pushDelta(payload.cuid, { type: 'metrics:invalidate' });
  }

  private async handleInspectionCancelled(payload: InspectionCancelledPayload): Promise<void> {
    if (!payload?.cuid) return;
    await this.pushDelta(payload.cuid, { type: 'metrics:invalidate' });
  }

  private async handleExpenseChanged(payload: { cuid: string }): Promise<void> {
    if (!payload?.cuid) return;
    await this.pushDelta(payload.cuid, { type: 'metrics:invalidate' });
  }

  private async handleUserSignup(payload: { cuid: string }): Promise<void> {
    if (!payload?.cuid) return;
    // New user created — invalidate dashboard so user counts refresh
    await this.pushDelta(payload.cuid, { type: 'metrics:invalidate' });
  }

  private async clearDashboardCache(cuid: string): Promise<void> {
    try {
      await this.redisService.client.del(DASHBOARD_CACHE_KEY(cuid));
    } catch (err) {
      this.log.warn({ err, cuid }, 'Could not clear cached dashboard stats');
    }
  }

  /** Cached per client; a cache failure just falls through to the database. */
  async getDashboardStats(cuid: string): Promise<IDashboardStats> {
    try {
      const cached = await this.redisService.client.get(DASHBOARD_CACHE_KEY(cuid));
      if (cached) return JSON.parse(cached) as IDashboardStats;
    } catch (err) {
      this.log.warn({ err, cuid }, 'Could not read cached dashboard stats');
    }

    const stats = await this.computeDashboardStats(cuid);
    try {
      await this.redisService.client.set(DASHBOARD_CACHE_KEY(cuid), JSON.stringify(stats), {
        EX: DASHBOARD_CACHE_TTL_SECONDS,
      });
    } catch (err) {
      this.log.warn({ err, cuid }, 'Could not cache dashboard stats');
    }
    return stats;
  }

  private async computeDashboardStats(cuid: string): Promise<IDashboardStats> {
    const [
      leases,
      payments,
      unitCounts,
      propertyCount,
      users,
      maintenance,
      inspections,
      expenseStats,
      client,
    ] = await Promise.all([
      this.leaseDAO.getLeaseStats(cuid),
      this.paymentDAO.getPaymentStats(cuid),
      this.propertyUnitDAO.getPropertyUnitCounts(cuid),
      this.propertyDAO.getPropertyCount(cuid),
      this.userDAO.getUserStats(cuid),
      this.maintenanceRequestDAO.getStats(cuid),
      this.inspectionDAO.getStats(cuid),
      this.expenseDAO.getExpenseStats(cuid),
      this.clientDAO.findFirst({ cuid, deletedAt: null }),
    ]);

    const properties = { ...unitCounts, propertyCount };

    // Top-level totals are in the account's own currency only. Other currencies (e.g. USD
    // leases on a naira account) stay in byCurrency and are never added into these totals.
    const clientCurrency = (client?.settings?.defaultCurrency || 'USD').toUpperCase();

    const primaryPayment = payments.byCurrency.find((c) => c.currency === clientCurrency);
    const primaryExpense = expenseStats.byCurrency.find((c) => c.currency === clientCurrency);

    return {
      leases: {
        ...leases,
        totalMonthlyRent:
          leases.monthlyRentByCurrency.find((c: any) => c.currency === clientCurrency)?.total ?? 0,
      },
      payments: {
        byCurrency: payments.byCurrency,
        monthRevenue: primaryPayment?.monthRevenue ?? 0,
        totalRevenue: primaryPayment?.totalRevenue ?? 0,
        pendingAmount: primaryPayment?.pendingAmount ?? 0,
        overdueCount: payments.overdueCount,
        totalCount: payments.totalCount,
        onTimeRate: payments.onTimeRate,
        avgPaymentDelayDays: payments.avgPaymentDelayDays,
      },
      expenses: {
        byCurrency: expenseStats.byCurrency,
        monthExpenses: primaryExpense?.monthExpenses ?? 0,
        totalExpenses: primaryExpense?.totalExpenses ?? 0,
        totalCount: expenseStats.totalCount,
        netIncomeByCurrency: (() => {
          const allCurrencies = new Set([
            ...expenseStats.byCurrency.map((c) => c.currency),
            ...payments.byCurrency.map((c) => c.currency),
          ]);
          return [...allCurrencies].map((currency) => {
            const revenue =
              payments.byCurrency.find((c) => c.currency === currency)?.monthRevenue ?? 0;
            const expenses =
              expenseStats.byCurrency.find((c) => c.currency === currency)?.monthExpenses ?? 0;
            return { currency, netIncome: revenue - expenses };
          });
        })(),
      },
      properties,
      users,
      maintenance: {
        activeCount:
          maintenance.open +
          maintenance.assigned +
          maintenance.inProgress +
          maintenance.awaitingInvoice +
          maintenance.pending,
        open: maintenance.open,
        assigned: maintenance.assigned,
        inProgress: maintenance.inProgress,
        awaitingInvoice: maintenance.awaitingInvoice,
        completed: maintenance.completed,
        cancelled: maintenance.cancelled,
        pending: maintenance.pending,
        avgResolutionDays: maintenance.avgResolutionDays,
        byPriority: maintenance.byPriority,
        byCategory: maintenance.byCategory,
      },
      inspections: {
        activeCount: inspections.scheduled + inspections.inProgress + inspections.submitted,
        avgCompletionDays: inspections.avgCompletionDays,
        byType: inspections.byType,
        inProgress: inspections.inProgress,
        scheduled: inspections.scheduled,
        submitted: inspections.submitted,
        cancelled: inspections.cancelled,
        approved: inspections.approved,
        rejected: inspections.rejected,
        disputed: inspections.disputed,
        total: inspections.total,
      },
      primaryCurrency: clientCurrency,
      generatedAt: new Date(),
    };
  }

  async getHistory(
    cuid: string,
    metricType: MetricType,
    from: Date,
    to: Date
  ): Promise<IMetricsSnapshot[]> {
    return this.metricsDAO.findByDateRange(cuid, metricType, from, to);
  }

  async getTrend(cuid: string, metricType: MetricType, days: number = 30): Promise<ITrendResult> {
    const data = await this.metricsDAO.findSince(cuid, metricType, days * 2);

    const midpoint = dayjs().subtract(days, 'day');

    const recent = data.filter((d) => !dayjs(d.timestamp).isBefore(midpoint));
    const prior = data.filter((d) => dayjs(d.timestamp).isBefore(midpoint));

    const primaryKey = this.getPrimaryMeasurementKey(metricType);
    const recentAvg = this.avg(recent, primaryKey);
    const priorAvg = this.avg(prior, primaryKey);

    return { data: recent, changePercent: calcPercentChange(recentAvg, priorAvg) };
  }

  // ─── Cron snapshot helpers ─────────────────────────────────────────────────

  private async captureLeaseSnapshot(cuid: string): Promise<void> {
    const stats = await this.leaseDAO.getLeaseStats(cuid);
    const measurements: Record<string, number> = {
      totalLeases: stats.totalLeases,
      activeLeases: stats.leasesByStatus.active,
      occupancyRate: stats.occupancyRate,
      expiringIn30Days: stats.expiringIn30Days,
    };
    for (const item of stats.monthlyRentByCurrency) {
      measurements[`totalMonthlyRent_${item.currency}`] = item.total;
    }
    await this.metricsDAO.insertSnapshot(cuid, MetricType.LEASE, measurements);
  }

  private async capturePropertySnapshot(cuid: string): Promise<void> {
    const counts = await this.propertyUnitDAO.getPropertyUnitCounts(cuid);
    await this.metricsDAO.insertSnapshot(cuid, MetricType.PROPERTY, {
      total: counts.total,
      occupied: counts.occupied,
      vacant: counts.vacant,
      occupancyRate: counts.occupancyRate,
    });
  }

  private async capturePaymentSnapshot(cuid: string): Promise<void> {
    const stats = await this.paymentDAO.getPaymentStats(cuid);
    const measurements: Record<string, number> = {
      overdueCount: stats.overdueCount,
      onTimeRate: stats.onTimeRate,
    };
    for (const item of stats.byCurrency) {
      measurements[`totalRevenue_${item.currency}`] = item.totalRevenue;
      measurements[`monthRevenue_${item.currency}`] = item.monthRevenue;
      measurements[`pendingAmount_${item.currency}`] = item.pendingAmount;
    }
    await this.metricsDAO.insertSnapshot(cuid, MetricType.PAYMENT, measurements);
  }

  private async captureUserSnapshot(cuid: string): Promise<void> {
    const stats = await this.userDAO.getUserStats(cuid);
    await this.metricsDAO.insertSnapshot(cuid, MetricType.USER, {
      total: stats.total,
      tenants: stats.tenants,
      staff: stats.staff,
    });
  }

  private async captureMaintenanceSnapshot(cuid: string): Promise<void> {
    const stats = await this.maintenanceRequestDAO.getStats(cuid);
    await this.metricsDAO.insertSnapshot(cuid, MetricType.MAINTENANCE, {
      open: stats.open,
      assigned: stats.assigned,
      inProgress: stats.inProgress,
      completed: stats.completed,
      cancelled: stats.cancelled,
      avgResolutionDays: stats.avgResolutionDays,
    });
  }

  private async captureInspectionSnapshot(cuid: string): Promise<void> {
    const stats = await this.inspectionDAO.getStats(cuid);
    await this.metricsDAO.insertSnapshot(cuid, MetricType.INSPECTION, {
      scheduled: stats.scheduled,
      inProgress: stats.inProgress,
      submitted: stats.submitted,
      approved: stats.approved,
      rejected: stats.rejected,
      disputed: stats.disputed,
      cancelled: stats.cancelled,
      avgCompletionDays: stats.avgCompletionDays,
    });
  }

  // ─── Private helpers ───────────────────────────────────────────────────────

  private getPrimaryMeasurementKey(metricType: MetricType): string {
    const map: Record<MetricType, string> = {
      [MetricType.LEASE]: 'activeLeases',
      [MetricType.PAYMENT]: 'overdueCount',
      [MetricType.PROPERTY]: 'occupancyRate',
      [MetricType.USER]: 'total',
      [MetricType.MAINTENANCE]: 'open',
      [MetricType.INSPECTION]: 'scheduled',
    };
    return map[metricType];
  }

  private avg(snapshots: IMetricsSnapshot[], key: string): number {
    if (snapshots.length === 0) return 0;
    const sum = snapshots.reduce((acc, s) => acc + (s.measurements[key] ?? 0), 0);
    return sum / snapshots.length;
  }

  async destroy(): Promise<void> {
    this.emitterService.off(EventTypes.PAYMENT_SUCCEEDED, this.onPaymentSucceeded);
    this.emitterService.off(EventTypes.PAYMENT_OVERDUE, this.onPaymentOverdue);
    this.emitterService.off(EventTypes.PAYMENT_REFUNDED, this.onPaymentRefunded);
    this.emitterService.off(EventTypes.MAINTENANCE_REQUEST_CREATED, this.onMaintenanceCreated);
    this.emitterService.off(EventTypes.MAINTENANCE_REQUEST_COMPLETED, this.onMaintenanceCompleted);
    this.emitterService.off(EventTypes.MAINTENANCE_REQUEST_CANCELLED, this.onMaintenanceCancelled);
    this.emitterService.off(EventTypes.UNIT_STATUS_CHANGED, this.onUnitStatusChanged);
    this.emitterService.off(EventTypes.LEASE_ESIGNATURE_COMPLETED, this.onLeaseEsigCompleted);
    this.emitterService.off(EventTypes.INSPECTION_SCHEDULED, this.onInspectionScheduled);
    this.emitterService.off(EventTypes.INSPECTION_SUBMITTED, this.onInspectionSubmitted);
    this.emitterService.off(EventTypes.INSPECTION_APPROVED, this.onInspectionApproved);
    this.emitterService.off(EventTypes.INSPECTION_REJECTED, this.onInspectionRejected);
    this.emitterService.off(EventTypes.INSPECTION_DISPUTED, this.onInspectionDisputed);
    this.emitterService.off(EventTypes.INSPECTION_CANCELLED, this.onInspectionCancelled);
    this.emitterService.off(EventTypes.EXPENSE_CREATED, this.onExpenseChanged);
    this.emitterService.off(EventTypes.EXPENSE_UPDATED, this.onExpenseChanged);
    this.emitterService.off(EventTypes.EXPENSE_DELETED, this.onExpenseChanged);
    this.emitterService.off(EventTypes.USER_SIGNUP_INITIATED, this.onUserSignup);
    for (const event of DASHBOARD_CACHE_CLEAR_EVENTS) {
      this.emitterService.off(event, this.onDashboardCountChanged);
    }
  }
}
