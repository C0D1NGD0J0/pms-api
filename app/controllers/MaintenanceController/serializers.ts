import { IUserRoleType, RoleHelpers, ROLES } from '@shared/constants/roles.constants';

/**
 * Picks a subset of keys from an object.
 * Used to build explicit allow-lists rather than omit-lists,
 * so new fields added to the service response are not accidentally
 * leaked to restricted roles.
 */
function pick(obj: Record<string, any>, keys: string[]): Record<string, any> {
  const out: Record<string, any> = {};
  for (const key of keys) {
    if (key in obj) out[key] = obj[key];
  }
  return out;
}

/**
 * Fields shared by all roles — no sensitive financial or internal data.
 */
const COMMON_FIELDS = [
  'mruid',
  'cuid',
  'title',
  'description',
  'status',
  'priority',
  'category',
  'createdAt',
  'updatedAt',
  'completedAt',
  'scheduledDate',
  'locationDescription',
  'permissionToEnter',
  'hasPet',
  'availabilityInfo',
  'propertyId',
  'propertyAddress',
  'propertyUnit',
  'vendorId',
  'vendorName',
  'completionNotes',
  'media',
  'notes',
  'isBillable',
  'tenantFeedback',
] as const;

/**
 * Full detail serializer for a single maintenance request.
 *
 * Role allow-lists:
 *   - Employee (PM / admin / staff): full response
 *   - Vendor: own work + financials, no tenant PII or PM-internal fields
 *   - Tenant / unit owner: minimal — status / scheduling / their invoice summary, no cost or PII
 */
export function serializeMaintenanceRequest(
  data: Record<string, any>,
  role: IUserRoleType
): Record<string, any> {
  if (RoleHelpers.isEmployeeRole(role)) {
    return withPublicTechnician(data);
  }

  if (role === ROLES.VENDOR) {
    const out = pick(data, [
      ...COMMON_FIELDS,
      'assignedAt',
      'workOrder',
      'workOrderHistory',
      'invoice',
    ]);

    // Work order — vendor gets full access (they submitted it)
    // No additional filtering needed

    // Invoice — vendor sees their own payout info + tenant payment status
    // (so they know when payout is available)
    if (out.invoice) {
      out.invoice = pick(out.invoice, [
        'invuid',
        'submittedAt',
        'amountInCents',
        'currency',
        'description',
        'status',
        'source',
        'attachmentUrl',
        'attachmentKey',
        'reviewedAt',
        'rejectionReason',
        'externalInvoiceId',
        'externalInvoiceUrl',
        'vendorPayoutStatus',
        'vendorPaidAt',
        'tenantPaymentStatus',
      ]);
    }

    // Assigned technician — vendor coordinates with their own tech; full access
    if (data.assignedTechnician) {
      out.assignedTechnician = toPublicTechnician(data.assignedTechnician);
    }

    return out;
  }

  // Unit owners see the same trimmed view as tenants
  if (role === ROLES.TENANT || role === ROLES.OWNER) {
    const out = pick(data, [...COMMON_FIELDS, 'assignedAt']);

    // Work order — tenant sees scope + status for context; estimated cost is hidden
    if (data.workOrder) {
      out.workOrder = pick(data.workOrder, [
        'status',
        'scope',
        'notes',
        'rejectionReason',
        'submittedAt',
      ]);
    }

    // Invoice — tenant sees their own billing summary; no raw cost or line items
    if (data.invoice) {
      out.invoice = pick(data.invoice, [
        'invuid',
        'status',
        'currency',
        'description',
        'isBillable',
        'attachmentUrl',
        'externalInvoiceUrl',
        'rejectionReason',
        'reviewedAt',
        'tenantPaymentStatus',
        'stripeReceiptUrl',
      ]);
    }

    // Technician — tenant sees name only (no PII: no phone, no email)
    if (data.assignedTechnician) {
      out.assignedTechnician = pick(data.assignedTechnician, ['name', 'specialization']);
    }

    return out;
  }

  // Fallback: unknown role → return common fields only (fail safe)
  return pick(data, [...COMMON_FIELDS]);
}

/**
 * List-item serializer for maintenance request list responses.
 * List items carry a smaller field set than detail — we primarily guard
 * against tenant/vendor seeing estimatedCost or vendorName on list items.
 */
export function serializeMaintenanceRequestListItem(
  data: Record<string, any>,
  role: IUserRoleType
): Record<string, any> {
  if (RoleHelpers.isEmployeeRole(role)) {
    return withPublicTechnician(data);
  }

  if (role === ROLES.VENDOR) {
    // Vendor list — strip tenant PII and PM-internal fields
    const {
      tenantName,
      tenantId,
      estimatedCost,
      aiAnalysis,
      internalNotes,
      leaseEndDate,
      ...rest
    } = data;
    void tenantName;
    void tenantId;
    void estimatedCost;
    void aiAnalysis;
    void internalNotes;
    void leaseEndDate;
    return withPublicTechnician(rest);
  }

  // Unit owners see the same trimmed view as tenants
  if (role === ROLES.TENANT || role === ROLES.OWNER) {
    // Tenant list — strip all cost, PM-internal, and PII fields
    const {
      estimatedCost,
      actualCost,
      aiAnalysis,
      internalNotes,
      leaseEndDate,
      tenantName,
      ...rest
    } = data;
    void estimatedCost;
    void actualCost;
    void aiAnalysis;
    void internalNotes;
    void leaseEndDate;
    void tenantName;
    return withPublicTechnician(rest);
  }

  return withPublicTechnician(data);
}

/**
 * Serializes the maintenance request a write endpoint returns with the same role allow-list
 * as the detail read, so mutation responses never carry fields reads hide
 * (e.g. assignedTechnician.userId). Accepts a Mongoose document or a plain object.
 */
export function serializeMaintenanceRequestResult<T extends { data?: any }>(
  result: T,
  role: IUserRoleType
): T {
  const request = result.data?.toObject ? result.data.toObject() : result.data;
  if (!request) return result;
  return { ...result, data: serializeMaintenanceRequest(request, role) };
}

export function withPublicTechnician(data: Record<string, any>): Record<string, any> {
  if (!data.assignedTechnician) return data;
  return { ...data, assignedTechnician: toPublicTechnician(data.assignedTechnician) };
}

/**
 * Public shape of the assigned technician — the internal userId (Mongo _id) is never exposed;
 * clients identify the technician by uid (absent on requests accepted before uids were stored).
 */
export function toPublicTechnician(technician: Record<string, any>): Record<string, any> {
  return pick(technician, ['uid', 'name', 'phone', 'email', 'specialization']);
}
