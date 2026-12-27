import dayjs from 'dayjs';
import { Types } from 'mongoose';
import { IUserRole } from '@shared/constants/roles.constants';
import { ValidationRequestError } from '@shared/customErrors';
import { ILeaseESignatureStatusEnum, LeaseStatus } from '@interfaces/lease.interface';
import { LIFECYCLE_MANAGED_LEASE_FIELDS, IMMUTABLE_LEASE_FIELDS } from '@utils/constants';
import {
  assertLeaseMeetsJurisdictionRules,
  assignUploadedLeaseDocumentTypes,
  hasSignatureInvalidatingChanges,
  calculateNextAnnualPaymentDate,
  generatePendingChangesPreview,
  calculateFinancialSummary,
  getLeaseJurisdictionTerms,
  assertAnnualRentAvailable,
  getLeasePropertyCurrency,
  calculateRenewalMetadata,
  calculateNextPaymentDate,
  findActiveLeaseAgreement,
  validateLeaseTermination,
  validateAnnualLeaseTerm,
  applyRentFrequencyRules,
  rejectRestrictedFields,
  constructActivityFeed,
  getLeaseMarketAddress,
  buildManualSignatures,
  filterDocumentsByRole,
  validateAllowedFields,
  resolveLeaseCurrency,
  hasHighImpactChanges,
  buildLeaseTimeline,
  sanitizeUpdateData,
  findActiveLeasePDF,
  hasLeaseBeenSigned,
  filterLeaseByRole,
} from '@services/lease/leaseHelpers';

describe('Lease Helpers', () => {
  describe('rejectRestrictedFields', () => {
    const rejectImmutable = (data: object) =>
      rejectRestrictedFields(data, IMMUTABLE_LEASE_FIELDS, 'lease.errors.immutableFields');
    const rejectLifecycle = (data: object) =>
      rejectRestrictedFields(
        data,
        LIFECYCLE_MANAGED_LEASE_FIELDS,
        'lease.errors.lifecycleManagedFields'
      );

    it('should pass for ordinary editable fields', () => {
      expect(() => rejectImmutable({ internalNotes: [] })).not.toThrow();
      expect(() => rejectLifecycle({ fees: { rentAmount: 1000 } })).not.toThrow();
    });

    it('should throw for immutable field updates', () => {
      expect(() => rejectImmutable({ tenantId: 'new-id' })).toThrow(ValidationRequestError);
    });

    it.each(['status', 'approvalStatus', 'eSignature', 'signatures', 'signedDate'])(
      'should reject lifecycle-managed %s regardless of lease status',
      (field) => {
        expect(() => rejectLifecycle({ [field]: 'x' })).toThrow(ValidationRequestError);
      }
    );
  });

  describe('validateAllowedFields', () => {
    it('should allow all fields for DRAFT status', () => {
      expect(() =>
        validateAllowedFields({ fees: { rentAmount: 1000 } } as any, LeaseStatus.DRAFT)
      ).not.toThrow();
    });

    it('should reject disallowed fields for ACTIVE status', () => {
      expect(() =>
        validateAllowedFields({ fees: { rentAmount: 1000 } } as any, LeaseStatus.ACTIVE)
      ).toThrow(ValidationRequestError);
    });

    it('should allow internalNotes for ACTIVE status', () => {
      expect(() => validateAllowedFields({ internalNotes: [] }, LeaseStatus.ACTIVE)).not.toThrow();
    });
  });

  describe('hasHighImpactChanges', () => {
    it('should return true for property changes', () => {
      expect(hasHighImpactChanges({ property: { id: 'prop-123' } } as any)).toBe(true);
    });

    it('should return true for fees changes', () => {
      expect(hasHighImpactChanges({ fees: { rentAmount: 1500 } } as any)).toBe(true);
    });

    it('should return false for low-impact changes', () => {
      expect(hasHighImpactChanges({ internalNotes: [] } as any)).toBe(false);
    });
  });

  describe('hasSignatureInvalidatingChanges', () => {
    it('should return true for fees changes', () => {
      expect(hasSignatureInvalidatingChanges({ fees: { rentAmount: 1500 } } as any)).toBe(true);
    });

    it('should return true for duration changes', () => {
      expect(hasSignatureInvalidatingChanges({ duration: { monthCount: 24 } } as any)).toBe(true);
    });

    it('should return false for property changes', () => {
      expect(hasSignatureInvalidatingChanges({ property: { id: 'prop' } } as any)).toBe(false);
    });
  });
});

describe('calculateNextPaymentDate — due day clamped to the month length', () => {
  const longAgo = new Date('2025-01-01T00:00:00Z');

  afterEach(() => {
    jest.useRealTimers();
  });

  const nextDueFrom = (today: string, rentDueDay: number) => {
    jest.useFakeTimers().setSystemTime(new Date(today));
    return calculateNextPaymentDate(rentDueDay, longAgo);
  };

  it('uses the last day of a 30-day month for a due day of 31 (no roll into next month)', () => {
    const next = nextDueFrom('2026-04-10T12:00:00', 31)!;
    expect([next.getFullYear(), next.getMonth(), next.getDate()]).toEqual([2026, 3, 30]);
  });

  it('uses Feb 28 for a due day of 30 in a non-leap year', () => {
    const next = nextDueFrom('2027-02-05T12:00:00', 30)!;
    expect([next.getFullYear(), next.getMonth(), next.getDate()]).toEqual([2027, 1, 28]);
  });

  it('clamps the following month too once this month’s due date has passed', () => {
    // Jan 31 has passed on Jan 31 itself → next is Feb 28, not Mar 3
    const next = nextDueFrom('2027-01-31T12:00:00', 31)!;
    expect([next.getFullYear(), next.getMonth(), next.getDate()]).toEqual([2027, 1, 28]);
  });

  it('keeps ordinary due days unchanged', () => {
    const next = nextDueFrom('2026-04-10T12:00:00', 15)!;
    expect([next.getFullYear(), next.getMonth(), next.getDate()]).toEqual([2026, 3, 15]);
  });
});

describe('calculateRenewalMetadata — renewal form money in major units', () => {
  it('returns fees and pet fees in major units for the renewal form', () => {
    const lease: any = {
      status: LeaseStatus.ACTIVE,
      duration: { endDate: new Date(Date.now() + 20 * 24 * 60 * 60 * 1000) },
      fees: {
        rentAmount: 150000,
        securityDeposit: 75050,
        lateFeeAmount: 2500,
        currency: 'CAD',
        rentDueDay: 1,
      },
      petPolicy: { allowed: true, deposit: 30000, monthlyFee: 4500, maxPets: 2 },
      renewalOptions: { autoRenew: false },
    };

    const formData = calculateRenewalMetadata(lease, true)!.renewalFormData!;

    expect(formData.fees).toEqual(
      expect.objectContaining({ rentAmount: 1500, securityDeposit: 750.5, lateFeeAmount: 25 })
    );
    expect(formData.petPolicy).toEqual({ allowed: true, deposit: 300, monthlyFee: 45, maxPets: 2 });
  });

  it('names the property and unit by pid and puid, never by ObjectId', () => {
    const lease: any = {
      status: LeaseStatus.ACTIVE,
      duration: { endDate: new Date(Date.now() + 20 * 24 * 60 * 60 * 1000) },
      tenantId: '507f1f77bcf86cd799439013',
      propertyInfo: { id: '507f1f77bcf86cd799439011', pid: 'PROPERTY0001', address: '1 Main St' },
      propertyUnitInfo: { id: '507f1f77bcf86cd799439012', puid: 'UNIT00000001' },
      tenantInfo: { _id: '507f1f77bcf86cd799439014', fullname: 'Ada Lovelace' },
    };

    const formData = calculateRenewalMetadata(lease, true)!.renewalFormData!;

    expect(formData.property).toEqual({
      pid: 'PROPERTY0001',
      puid: 'UNIT00000001',
      address: '1 Main St',
    });
    expect(formData.tenant).toEqual({ fullname: 'Ada Lovelace' });
  });

  it('uses the same 30-day default for the renewal window and the stored notice period', () => {
    const lease: any = {
      status: LeaseStatus.ACTIVE,
      duration: { endDate: new Date(Date.now() + 45 * 24 * 60 * 60 * 1000) },
      renewalOptions: { autoRenew: false },
    };

    const metadata = calculateRenewalMetadata(lease, true)!;

    expect(metadata.renewalWindowDays).toBe(30);
    expect(metadata.renewalFormData!.renewalOptions.noticePeriodDays).toBe(30);
    expect(metadata.isEligible).toBe(false); // 45 days out: window not open yet
  });
});

describe('generatePendingChangesPreview — pet fees', () => {
  it('formats staged pet fees (cents) for display like the fees', () => {
    const lease: any = {
      pendingChanges: {
        updatedBy: 'staff-id',
        petPolicy: { allowed: true, deposit: 25000, monthlyFee: 5000 },
      },
    };
    const admin: any = { sub: 'admin-id', client: { role: 'admin' } };

    const preview = generatePendingChangesPreview(lease, admin);

    expect(preview.changes.petPolicy).toEqual({
      allowed: true,
      deposit: '250.00',
      monthlyFee: '50.00',
    });
  });
});

describe('hasLeaseBeenSigned — uploaded lease document type', () => {
  const unsigned = { status: LeaseStatus.DRAFT } as any;

  it.each([
    LeaseStatus.DRAFT,
    LeaseStatus.READY_FOR_SIGNATURE,
    LeaseStatus.PENDING_SIGNATURE,
    LeaseStatus.DRAFT_RENEWAL,
    LeaseStatus.CANCELLED,
  ])('is false for an unsigned %s lease', (status) => {
    expect(hasLeaseBeenSigned({ status } as any)).toBe(false);
  });

  it.each([LeaseStatus.ACTIVE, LeaseStatus.EXPIRED, LeaseStatus.TERMINATED, LeaseStatus.COMPLETED])(
    'is true once the lease reached %s',
    (status) => {
      expect(hasLeaseBeenSigned({ status } as any)).toBe(true);
    }
  );

  it('is true when signedDate is set (manual signing)', () => {
    expect(hasLeaseBeenSigned({ ...unsigned, signedDate: new Date() })).toBe(true);
  });

  it('is true when the e-signature completed', () => {
    expect(
      hasLeaseBeenSigned({
        ...unsigned,
        eSignature: { status: ILeaseESignatureStatusEnum.SIGNED },
      })
    ).toBe(true);
  });

  it('is false for a sent or declined e-signature on a draft lease', () => {
    expect(
      hasLeaseBeenSigned({ ...unsigned, eSignature: { status: ILeaseESignatureStatusEnum.SENT } })
    ).toBe(false);
    expect(
      hasLeaseBeenSigned({
        ...unsigned,
        eSignature: { status: ILeaseESignatureStatusEnum.DECLINED },
      })
    ).toBe(false);
  });

  it('types untyped uploads as lease_agreement before signing', () => {
    expect(
      assignUploadedLeaseDocumentTypes(unsigned, [{ key: 'a' } as { documentType?: string }])
    ).toEqual([{ key: 'a', documentType: 'lease_agreement' }]);
  });

  it('stamps untyped uploads and keeps an explicit type (generated agreement PDF)', () => {
    const signed = { status: LeaseStatus.ACTIVE } as any;
    const typed = assignUploadedLeaseDocumentTypes(signed, [
      { key: 'a' },
      { key: 'b', documentType: 'lease_agreement' },
    ]);

    expect(typed).toEqual([
      { key: 'a', documentType: 'other' },
      { key: 'b', documentType: 'lease_agreement' },
    ]);
  });
});

describe('lease contract documents — signed copy vs agreement', () => {
  const agreement = { key: 'agreement', documentType: 'lease_agreement', status: 'active' };
  const signedLease = { key: 'signed', documentType: 'signed_lease', status: 'active' };
  const oldSigned = { key: 'old-signed', documentType: 'signed_lease', status: 'inactive' };

  it('findActiveLeasePDF prefers the active signed copy, else the agreement', () => {
    expect(findActiveLeasePDF({ leaseDocuments: [agreement, signedLease] } as any)?.key).toBe(
      'signed'
    );
    expect(findActiveLeasePDF({ leaseDocuments: [agreement, oldSigned] } as any)?.key).toBe(
      'agreement'
    );
  });

  it('findActiveLeaseAgreement only returns the agreement (the document sent for signing)', () => {
    expect(findActiveLeaseAgreement({ leaseDocuments: [signedLease, agreement] } as any)?.key).toBe(
      'agreement'
    );
    expect(findActiveLeaseAgreement({ leaseDocuments: [signedLease] } as any)).toBeUndefined();
  });

  it('filterDocumentsByRole shows tenants only current documents, staff every version', () => {
    const documents = [agreement, signedLease, oldSigned, { key: 'gone', status: 'deleted' }];

    expect(filterDocumentsByRole(documents, IUserRole.TENANT).map((doc) => doc.key)).toEqual([
      'agreement',
      'signed',
    ]);
    expect(filterDocumentsByRole(documents, IUserRole.SUPER_ADMIN)).toHaveLength(4);
    expect(filterDocumentsByRole(documents, IUserRole.MANAGER)).toHaveLength(4);
  });
});

describe('buildManualSignatures', () => {
  const tenantId = new Types.ObjectId();
  const managerId = new Types.ObjectId().toString();
  const signedAt = new Date('2026-01-15');

  it('adds a tenant signature when no tenant signer is listed', () => {
    const signatures = buildManualSignatures({ tenantId }, [], managerId, signedAt);

    expect(signatures).toEqual([
      expect.objectContaining({ role: 'tenant', signatureMethod: 'manual', signedAt }),
    ]);
    expect(signatures[0].userId?.toString()).toBe(tenantId.toString());
  });

  it('links tenant and manager signers to their accounts, others by name/email only', () => {
    const signatures = buildManualSignatures(
      { tenantId: { _id: tenantId } as any },
      [
        { name: 'Tia', email: 'tia@test.com', role: 'tenant' },
        { name: 'Mia', email: 'mia@test.com', role: 'property_manager' },
        { name: 'Lou', email: 'lou@test.com', role: 'landlord' },
      ],
      managerId,
      signedAt
    );

    expect(signatures).toHaveLength(3);
    expect(signatures[0].userId?.toString()).toBe(tenantId.toString());
    expect(signatures[1].userId?.toString()).toBe(managerId);
    expect(signatures[2].userId).toBeUndefined();
    expect(signatures[2].landlordInfo).toEqual({ name: 'Lou', email: 'lou@test.com' });
  });
});

describe("validateLeaseTermination — 'today' is the account's day", () => {
  // 9 PM in Toronto on Nov 1 — already Nov 2 in UTC
  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-11-02T01:00:00Z'));
  });
  afterEach(() => jest.useRealTimers());

  const lease = {
    duration: {
      startDate: new Date('2026-01-01T00:00:00Z'),
      endDate: new Date('2026-12-31T00:00:00Z'),
    },
    renewalOptions: { noticePeriodDays: 30 },
  } as any;

  const pastDateError = (timeZone: string) => {
    try {
      // Emergency waives the notice period, so only the past-date rule applies
      validateLeaseTermination(lease, new Date('2026-11-01T00:00:00Z'), 'emergency', timeZone);
    } catch (error) {
      return ((error as ValidationRequestError).errorInfo?.terminationDate ?? []).some((m) =>
        m.includes('cannot be in the past')
      );
    }
    return false;
  };

  it("accepts terminating today in the account's timezone", () => {
    expect(pastDateError('America/Toronto')).toBe(false);
  });

  it('treats the same day as past for an account on UTC', () => {
    expect(pastDateError('UTC')).toBe(true);
  });
});

describe('validateLeaseTermination — reports every failing rule', () => {
  const DAY_MS = 24 * 60 * 60 * 1000;
  const daysFromNow = (days: number) => new Date(Date.now() + days * DAY_MS);

  const lease = {
    duration: { startDate: daysFromNow(-10), endDate: daysFromNow(355) },
    renewalOptions: { noticePeriodDays: 30 },
  } as any;

  const termDateErrors = (terminationDate: Date): string[] => {
    try {
      validateLeaseTermination(lease, terminationDate);
    } catch (error) {
      expect(error).toBeInstanceOf(ValidationRequestError);
      return (error as ValidationRequestError).errorInfo?.terminationDate ?? [];
    }
    return [];
  };

  it('lists the past-date, notice and minimum-duration errors together', () => {
    const errors = termDateErrors(daysFromNow(-5));

    expect(errors).toHaveLength(3);
    expect(errors[0]).toMatch(/cannot be in the past/);
    expect(errors[1]).toMatch(/Minimum 30-day notice/);
    expect(errors[2]).toMatch(/active for at least 30 days/);
  });

  it('passes a date that meets every rule', () => {
    expect(termDateErrors(daysFromNow(60))).toEqual([]);
  });
});

describe('sanitizeUpdateData', () => {
  it("clears an empty unitId without changing the caller's object", () => {
    const update: any = { property: { id: 'PROPERTY0001', unitId: '' }, fees: { rentAmount: 1 } };

    const sanitized: any = sanitizeUpdateData(update);

    expect(sanitized.property).toEqual({ id: 'PROPERTY0001', unitId: undefined });
    expect(update.property.unitId).toBe('');
  });

  it('leaves nested objects for the caller to convert with createSafeMongoUpdate', () => {
    const sanitized: any = sanitizeUpdateData({ fees: { rentAmount: 1 } } as any);

    expect(sanitized).toEqual({ fees: { rentAmount: 1 } });
  });
});

describe('applyRentFrequencyRules', () => {
  const errorFields = (fn: () => void): string[] => {
    try {
      fn();
    } catch (error) {
      expect(error).toBeInstanceOf(ValidationRequestError);
      return Object.keys((error as ValidationRequestError).errorInfo ?? {});
    }
    return [];
  };

  it('leaves monthly fees untouched', () => {
    const fees: any = { rentAmount: 150000, lateFeeType: 'percentage' };
    applyRentFrequencyRules(fees);
    expect(fees).toEqual({ rentAmount: 150000, lateFeeType: 'percentage' });
  });

  it('drops an annual rent of 0 sent with a monthly lease (forms send it)', () => {
    const fees: any = { paymentFrequency: 'monthly', annualRentAmount: 0, rentAmount: 150000 };
    applyRentFrequencyRules(fees);
    expect(fees).toEqual({ paymentFrequency: 'monthly', rentAmount: 150000 });
  });

  it('sets the monthly rent to annual / 12 for an annual lease', () => {
    const fees: any = { paymentFrequency: 'annual', annualRentAmount: 120000000, rentAmount: 1 };
    applyRentFrequencyRules(fees);
    expect(fees.rentAmount).toBe(10000000);
  });

  it('requires the annual rent on an annual lease', () => {
    expect(errorFields(() => applyRentFrequencyRules({ paymentFrequency: 'annual' }))).toEqual([
      'fees.annualRentAmount',
    ]);
  });

  it('rejects a percentage late fee on an annual lease, including one already stored', () => {
    expect(
      errorFields(() =>
        applyRentFrequencyRules({
          paymentFrequency: 'annual',
          annualRentAmount: 100,
          lateFeeType: 'percentage',
        })
      )
    ).toEqual(['fees.lateFeeType']);

    // An update that only changes the amount still sees the stored percentage fee
    expect(
      errorFields(() =>
        applyRentFrequencyRules(
          { annualRentAmount: 200 },
          { fees: { paymentFrequency: 'annual', lateFeeType: 'percentage' } }
        )
      )
    ).toEqual(['fees.lateFeeType']);
  });

  it('uses the stored annual rent when an update leaves it out', () => {
    const fees: any = { securityDeposit: 0 };
    applyRentFrequencyRules(fees, {
      fees: { paymentFrequency: 'annual', annualRentAmount: 2400 },
    });
    expect(fees.rentAmount).toBe(200);
  });

  it('does not let an active lease change how often rent is paid', () => {
    expect(
      errorFields(() =>
        applyRentFrequencyRules(
          { paymentFrequency: 'annual', annualRentAmount: 1200 },
          { fees: { paymentFrequency: 'monthly' }, status: LeaseStatus.ACTIVE }
        )
      )
    ).toEqual(['fees.paymentFrequency']);

    // A draft can still switch
    const fees: any = { paymentFrequency: 'annual', annualRentAmount: 1200 };
    applyRentFrequencyRules(fees, { fees: {}, status: LeaseStatus.DRAFT });
    expect(fees.rentAmount).toBe(100);
  });
});

describe('annual leases — financial summary and next payment date', () => {
  afterEach(() => jest.useRealTimers());

  const annualLease = (overrides: Record<string, any> = {}) =>
    ({
      fees: {
        paymentFrequency: 'annual',
        annualRentAmount: 120000000,
        rentAmount: 10000000,
        securityDeposit: 5000000,
        rentDueDay: 1,
        currency: 'NGN',
        acceptedPaymentMethod: 'bank-transfer',
        paymentInstructions: 'GTBank USD 0123456789',
      },
      duration: { startDate: new Date('2026-03-15'), endDate: new Date('2028-03-14') },
      petPolicy: null,
      ...overrides,
    }) as any;

  it('shows the whole first lease-year as the first payment, with no pro-ration', () => {
    const summary = calculateFinancialSummary(annualLease());
    expect(summary.paymentFrequency).toBe('annual');
    expect(summary.annualRentAmountRaw).toBe(120000000);
    expect(summary.firstPaymentAmount).toBe(120000000);
    expect(summary.paymentInstructions).toBe('GTBank USD 0123456789');
  });

  it('keeps the monthly summary unchanged for monthly leases', () => {
    const summary = calculateFinancialSummary(
      annualLease({
        fees: { rentAmount: 150000, securityDeposit: 0, rentDueDay: 1, currency: 'CAD' },
        duration: { startDate: new Date('2026-03-01'), endDate: new Date('2027-02-28') },
      })
    );
    expect(summary.paymentFrequency).toBe('monthly');
    expect(summary.annualRentAmountRaw).toBeUndefined();
    expect(summary.firstPaymentAmount).toBe(150000);
  });

  it('is due on the start day, then on the next anniversary', () => {
    jest.useFakeTimers({ now: new Date(2026, 2, 15, 9) }); // the start day
    expect(dayjs(calculateNextAnnualPaymentDate(annualLease())).format('YYYY-MM-DD')).toBe(
      '2026-03-15'
    );

    jest.setSystemTime(new Date(2026, 9, 7, 9)); // between anniversaries
    expect(dayjs(calculateNextAnnualPaymentDate(annualLease())).format('YYYY-MM-DD')).toBe(
      '2027-03-15'
    );
  });

  it('has no next payment once the next anniversary falls after the lease end', () => {
    jest.useFakeTimers({ now: new Date(2027, 5, 1, 9) }); // next anniversary 2028-03-15
    expect(calculateNextAnnualPaymentDate(annualLease())).toBeNull();
  });
});

describe('validateAnnualLeaseTerm', () => {
  const day = (ymd: string) => new Date(`${ymd}T00:00:00Z`); // how date-only fields are stored
  const errorsFor = (lease: Parameters<typeof validateAnnualLeaseTerm>[0]) => {
    try {
      validateAnnualLeaseTerm(lease);
    } catch (error) {
      expect(error).toBeInstanceOf(ValidationRequestError);
      return (error as ValidationRequestError).errorInfo ?? {};
    }
    return {};
  };

  it('ignores leases paid monthly', () => {
    expect(
      errorsFor({
        paymentFrequency: 'monthly',
        type: 'month_to_month',
        startDate: day('2026-11-01'),
        endDate: day('2026-12-01'),
      })
    ).toEqual({});
  });

  it('accepts a full year, ending the day before the anniversary', () => {
    expect(
      errorsFor({
        paymentFrequency: 'annual',
        type: 'fixed_term',
        startDate: day('2026-11-01'),
        endDate: day('2027-10-31'),
      })
    ).toEqual({});
  });

  it('rejects a term a day short of 12 months', () => {
    expect(
      errorsFor({
        paymentFrequency: 'annual',
        type: 'fixed_term',
        startDate: day('2026-11-01'),
        endDate: day('2027-10-30'),
      })
    ).toHaveProperty(['duration.endDate']);
  });

  it('treats Feb 28 as the anniversary of a Feb 29 start, like the lease form', () => {
    const lease = { paymentFrequency: 'annual', type: 'fixed_term', startDate: day('2028-02-29') };
    expect(errorsFor({ ...lease, endDate: day('2029-02-27') })).toEqual({});
    expect(errorsFor({ ...lease, endDate: day('2029-02-26') })).toHaveProperty([
      'duration.endDate',
    ]);
  });

  it('rejects month-to-month', () => {
    expect(
      errorsFor({
        paymentFrequency: 'annual',
        type: 'month_to_month',
        startDate: day('2026-11-01'),
        endDate: day('2027-11-01'),
      })
    ).toHaveProperty('type');
  });
});

describe('assertLeaseMeetsJurisdictionRules', () => {
  const ontario = { state: 'Ontario', country: 'Canada' };
  const bc = { state: 'BC', country: 'Canada' };
  // Amounts in cents; rent is $2,000
  const lease = { rentAmount: 200000, securityDeposit: 0, currency: 'CAD' };

  const errorsFor = (address: object, overrides: object): Record<string, string[]> | null => {
    try {
      assertLeaseMeetsJurisdictionRules(address, { ...lease, ...overrides });
      return null;
    } catch (error) {
      expect(error).toBeInstanceOf(ValidationRequestError);
      return (error as any).errorInfo;
    }
  };

  it('blocks late fees and pet deposits in Ontario', () => {
    expect(errorsFor(ontario, { lateFeeAmount: 5000 })).toHaveProperty(['fees.lateFeeAmount']);
    expect(errorsFor(ontario, { lateFeeType: 'percentage', lateFeePercentage: 5 })).toHaveProperty([
      'fees.lateFeeAmount',
    ]);
    expect(errorsFor(ontario, { petDeposit: 10000 })).toHaveProperty(['petPolicy.deposit']);
  });

  it('caps the Ontario deposit at one month of rent', () => {
    expect(errorsFor(ontario, { securityDeposit: 200000 })).toBeNull();
    expect(errorsFor(ontario, { securityDeposit: 200001 })).toHaveProperty([
      'fees.securityDeposit',
    ]);
  });

  it('caps BC late fees at $25 and deposits at half a month', () => {
    expect(
      errorsFor(bc, { lateFeeAmount: 2500, securityDeposit: 100000, petDeposit: 100000 })
    ).toBeNull();
    expect(errorsFor(bc, { lateFeeAmount: 2600 })).toHaveProperty(['fees.lateFeeAmount']);
    // 5% of $2,000 is $100
    expect(errorsFor(bc, { lateFeeType: 'percentage', lateFeePercentage: 5 })).toHaveProperty([
      'fees.lateFeeAmount',
    ]);
    expect(errorsFor(bc, { securityDeposit: 100001 })).toHaveProperty(['fees.securityDeposit']);
    expect(errorsFor(bc, { petDeposit: 100001 })).toHaveProperty(['petPolicy.deposit']);
  });

  it('skips commercial leases and provinces without rules', () => {
    expect(
      errorsFor(ontario, { templateType: 'commercial-office', lateFeeAmount: 5000 })
    ).toBeNull();
    expect(errorsFor({ state: 'Alberta', country: 'Canada' }, { lateFeeAmount: 5000 })).toBeNull();
    expect(errorsFor({ state: 'Texas', country: 'USA' }, { lateFeeAmount: 5000 })).toBeNull();
  });
});

describe('getLeaseJurisdictionTerms', () => {
  it('names the province and adds Ontario lease wording', () => {
    const terms = getLeaseJurisdictionTerms({ state: 'ON', country: 'Canada' });
    expect(terms.jurisdiction).toBe('Ontario, Canada');
    expect(terms.securityDepositLabel).toBe("Last Month's Rent Deposit");
    expect(terms.securityDepositClause).toBeTruthy();
    expect(terms.paymentMethodNotice).toBeTruthy();
  });

  it('leaves the wording out for commercial leases and other places', () => {
    expect(
      getLeaseJurisdictionTerms({ state: 'ON', country: 'Canada' }, 'commercial-office')
        .securityDepositLabel
    ).toBeUndefined();
    expect(getLeaseJurisdictionTerms({ state: 'Lagos', country: 'Nigeria' })).toEqual({
      jurisdiction: 'Lagos, Nigeria',
      securityDepositLabel: undefined,
      securityDepositClause: undefined,
      paymentMethodNotice: undefined,
    });
    expect(getLeaseJurisdictionTerms({}).jurisdiction).toBe('State/Province');
  });
});

describe('assertAnnualRentAvailable', () => {
  const nigeria = { country: 'Nigeria' };
  const canada = { country: 'Canada' };

  it('allows rent paid yearly for a Nigerian property', () => {
    expect(() => assertAnnualRentAvailable('annual', nigeria)).not.toThrow();
  });

  it('rejects switching a Canadian lease to yearly, keyed to the frequency field', () => {
    try {
      assertAnnualRentAvailable('annual', canada, 'monthly');
      throw new Error('expected a rejection');
    } catch (error) {
      expect(error).toBeInstanceOf(ValidationRequestError);
      expect((error as ValidationRequestError).errorInfo).toHaveProperty(['fees.paymentFrequency']);
    }
  });

  it('leaves a lease already paid yearly alone, wherever it is', () => {
    expect(() => assertAnnualRentAvailable('annual', canada, 'annual')).not.toThrow();
  });

  it('ignores monthly rent', () => {
    expect(() => assertAnnualRentAvailable('monthly', canada)).not.toThrow();
  });
});

describe('getLeaseMarketAddress', () => {
  const propertyId = new Types.ObjectId();

  it("uses the property record's address, which has a country, over the lease's address text", async () => {
    const propertyDAO = {
      findFirst: jest.fn().mockResolvedValue({ address: { country: 'Nigeria' } }),
    } as any;

    const address = await getLeaseMarketAddress(propertyDAO, {
      cuid: 'C1',
      property: { id: propertyId, address: '123 Victoria Island, Lagos' },
    } as any);

    expect(address).toEqual({ country: 'Nigeria' });
    expect(propertyDAO.findFirst).toHaveBeenCalledWith(
      { _id: propertyId, cuid: 'C1' },
      { select: 'address' }
    );
  });

  it('falls back to the lease address text when the property is gone', async () => {
    const propertyDAO = { findFirst: jest.fn().mockResolvedValue(null) } as any;

    const address = await getLeaseMarketAddress(propertyDAO, {
      cuid: 'C1',
      property: { id: propertyId, address: '12 Admiralty Way, Lagos, Nigeria' },
    } as any);

    expect(address).toBe('12 Admiralty Way, Lagos, Nigeria');
  });
});

describe('resolveLeaseCurrency', () => {
  const currencyError = (fn: () => void): string[] => {
    try {
      fn();
    } catch (error) {
      expect(error).toBeInstanceOf(ValidationRequestError);
      return Object.keys((error as ValidationRequestError).errorInfo ?? {});
    }
    return [];
  };

  it("uses the property's currency by default", () => {
    expect(resolveLeaseCurrency('NGN', undefined, 'auto-debit')).toBe('NGN');
    expect(resolveLeaseCurrency('CAD', 'CAD', 'auto-debit')).toBe('CAD');
  });

  it('lets a Nigerian property bill in USD when rent is paid outside the app', () => {
    expect(resolveLeaseCurrency('NGN', 'USD', 'bank-transfer')).toBe('USD');
    expect(resolveLeaseCurrency('NGN', 'usd', 'cash')).toBe('USD');
  });

  it('refuses USD with automatic debit, which is naira only', () => {
    expect(currencyError(() => resolveLeaseCurrency('NGN', 'USD', 'auto-debit'))).toEqual([
      'fees.currency',
    ]);
    expect(currencyError(() => resolveLeaseCurrency('NGN', 'USD', undefined))).toEqual([
      'fees.currency',
    ]);
  });

  it('ignores any other requested currency, as before', () => {
    expect(resolveLeaseCurrency('CAD', 'USD', 'bank-transfer')).toBe('CAD');
    expect(resolveLeaseCurrency('NGN', 'EUR', 'bank-transfer')).toBe('NGN');
  });
});

describe('getLeasePropertyCurrency', () => {
  const propertyId = new Types.ObjectId();

  it("reads the property record's currency", async () => {
    const propertyDAO = {
      findFirst: jest.fn().mockResolvedValue({ fees: { currency: 'NGN' } }),
    } as any;

    const currency = await getLeasePropertyCurrency(propertyDAO, {
      cuid: 'C1',
      property: { id: propertyId },
    } as any);

    expect(currency).toBe('NGN');
    expect(propertyDAO.findFirst).toHaveBeenCalledWith(
      { _id: propertyId, cuid: 'C1', deletedAt: null },
      { select: 'fees' }
    );
  });

  it('returns nothing when the lease has no property reference', async () => {
    const propertyDAO = { findFirst: jest.fn() } as any;

    expect(await getLeasePropertyCurrency(propertyDAO, { cuid: 'C1' } as any)).toBeUndefined();
    expect(propertyDAO.findFirst).not.toHaveBeenCalled();
  });
});

describe('filterLeaseByRole — requests and signatures', () => {
  const signedAt = new Date('2026-11-02T12:00:00Z');
  const lease = {
    _id: new Types.ObjectId(),
    luid: 'LEASE0000001',
    status: LeaseStatus.ACTIVE,
    signatures: [{ role: 'tenant', signatureMethod: 'electronic', signedAt }],
    renewalRequest: { status: 'pending', requestedTermMonths: 12, submittedAt: signedAt },
    vacateRequest: { status: 'pending', reason: 'Relocating', submittedAt: signedAt },
    internalNotes: 'Staff only',
  } as any;
  const filter = (role: IUserRole) => filterLeaseByRole(lease, 'user-id', role) as any;

  it.each([IUserRole.TENANT, IUserRole.STAFF, IUserRole.MANAGER, IUserRole.SUPER_ADMIN])(
    'gives %s the pending renewal and vacate requests',
    (role) => {
      expect(filter(role).renewalRequest).toEqual(lease.renewalRequest);
      expect(filter(role).vacateRequest).toEqual(lease.vacateRequest);
    }
  );

  it.each([IUserRole.SUPER_ADMIN, IUserRole.ADMIN, IUserRole.MANAGER, IUserRole.STAFF])(
    'gives %s the signatures and internal notes',
    (role) => {
      expect(filter(role).signatures).toEqual(lease.signatures);
      expect(filter(role).internalNotes).toBe('Staff only');
    }
  );

  it('leaves out requests that were never made (empty subdocuments)', () => {
    const noRequests = {
      ...lease,
      vacateRequest: { decision: {} },
      renewalRequest: { decision: {} },
    };
    const filtered = filterLeaseByRole(noRequests, 'user-id', IUserRole.TENANT) as any;
    expect(filtered.vacateRequest).toBeUndefined();
    expect(filtered.renewalRequest).toBeUndefined();
  });

  it('keeps signatures and internal notes from tenants', () => {
    expect(filter(IUserRole.TENANT).signatures).toBeUndefined();
    expect(filter(IUserRole.TENANT).internalNotes).toBeUndefined();
  });
});

describe('constructActivityFeed', () => {
  const day = (n: number) => new Date(Date.UTC(2026, 4, n));
  const lease = {
    status: LeaseStatus.ACTIVE,
    createdAt: day(1),
    approvalDetails: [{ action: 'approved', timestamp: day(2) }],
    eSignature: { sentAt: day(3) },
    signatures: [
      { role: 'tenant', signedAt: day(5) },
      { role: 'property_manager', signedAt: day(6) },
    ],
    activatedAt: day(6),
    duration: {},
  } as any;

  it('tells the lease history newest first, with readable signer roles', () => {
    expect(constructActivityFeed(lease).map((a) => a.description)).toEqual([
      'Lease signed by property manager',
      'Lease activated',
      'Lease signed by tenant',
      'Lease sent for signature',
      'Lease approved',
      'Lease record created',
    ]);
  });
});

describe('buildLeaseTimeline for a terminated lease', () => {
  it('ends on the termination date and never reads as expiring soon', () => {
    const inThirtyDays = new Date(Date.now() + 30 * 864e5);
    const tenDaysAgo = new Date(Date.now() - 10 * 864e5);
    const timeline = buildLeaseTimeline({
      status: LeaseStatus.TERMINATED,
      duration: {
        startDate: new Date(Date.now() - 300 * 864e5),
        endDate: inThirtyDays,
        terminationDate: tenDaysAgo,
      },
    } as any);

    expect(timeline.isTerminated).toBe(true);
    expect(timeline.isExpiringSoon).toBe(false);
    expect(timeline.terminationDate).toBe(tenDaysAgo);
    expect(timeline.daysRemaining).toBeLessThanOrEqual(0);
  });
});
