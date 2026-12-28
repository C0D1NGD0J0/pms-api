import { z } from 'zod';
import {
  isKindAllowedForCategory,
  FacilityBillingFrequency,
  FACILITY_CATEGORY_KINDS,
  FacilityCategory,
  FacilityItemKind,
} from '@interfaces/facility.interface';

import { ValidateCuidSchema, shortUidString } from '../UtilsValidation';

const categories = Object.values(FacilityCategory) as [string, ...string[]];
const kinds = Object.values(FacilityItemKind) as [string, ...string[]];
const frequencies = Object.values(FacilityBillingFrequency) as [string, ...string[]];

// Upper limits keep balance sums well inside safe-integer range while allowing large
// naira amounts (10 billion minor units = ₦100,000,000 per entry)
const MAX_AMOUNT_IN_CENTS = 10_000_000_000;
const MAX_METER_READING = 1_000_000_000;

const amountInCents = z
  .number()
  .int()
  .min(0, 'Amount cannot be negative')
  .max(MAX_AMOUNT_IN_CENTS, 'Amount is too large');

const facilityItem = z
  .object({
    key: shortUidString.optional(),
    name: z.string().trim().min(1).max(60),
    category: z.enum(categories),
    kind: z.enum(kinds),
    amountInCents,
    meter: z
      .object({
        unitLabel: z.string().trim().min(1).max(20),
        ratePerUnitInCents: z.number().int().min(0).max(MAX_AMOUNT_IN_CENTS),
      })
      .optional(),
  })
  .refine((item) => item.kind !== FacilityItemKind.METERED || !!item.meter, {
    message: 'Metered items need a unit label and a rate per unit',
    path: ['meter'],
  })
  .superRefine((item, ctx) => {
    if (!isKindAllowedForCategory(item.category, item.kind)) {
      const allowed = FACILITY_CATEGORY_KINDS[item.category as FacilityCategory].join(' or ');
      ctx.addIssue({
        code: 'custom',
        message: `A ${item.category} service is billed as ${allowed}`,
        path: ['kind'],
      });
    }
  });

export const FacilityValidations = {
  cuidParams: ValidateCuidSchema,
  propertyParams: ValidateCuidSchema.extend({ pid: shortUidString }),
  leaseParams: ValidateCuidSchema.extend({ luid: shortUidString }),
  // An owner's wallet is reached through their unit
  ownerUnitParams: ValidateCuidSchema.extend({ puid: shortUidString }),
  batchParams: ValidateCuidSchema.extend({ pid: shortUidString, batchId: shortUidString }),

  propertySettings: z.object({
    billingFrequency: z.enum(frequencies),
    lowBalanceThresholdInCents: amountInCents,
    items: z.array(facilityItem).max(30),
  }),

  unitCharges: z.object({
    itemKey: shortUidString,
    description: z.string().trim().min(1).max(300),
    // The expense's public id (expuid), as the expense screens show it
    expuid: shortUidString.optional(),
    charges: z
      .array(
        z.object({
          // Wallet id from the summary/sheet rows: a lease's luid or an owner wallet's id
          accountId: shortUidString,
          amountInCents: z.number().int().min(1).max(MAX_AMOUNT_IN_CENTS),
        })
      )
      .min(1)
      .max(500),
  }),

  meterReadings: z.object({
    itemKey: shortUidString,
    readings: z
      .array(
        z.object({
          accountId: shortUidString,
          currentReading: z.number().finite().min(0).max(MAX_METER_READING),
          meterReset: z.boolean().optional(),
          // From the scan endpoint; the service checks the photo belongs to this wallet
          photoKey: z.string().trim().min(1).max(500).optional(),
          aiSuggestedReading: z
            .number()
            .finite()
            .min(0)
            .max(MAX_METER_READING)
            .nullable()
            .optional(),
        })
      )
      .min(1)
      .max(500),
  }),

  meterSheetQuery: z.object({ itemKey: shortUidString }),

  // Multipart form fields sent with the meter photo
  meterScan: z.object({ accountId: shortUidString, itemKey: shortUidString }),
  topUpReminder: z.object({ accountId: shortUidString }),

  clientSetting: z.object({ enabled: z.boolean() }),

  ownerBilling: z.object({
    enabled: z.boolean(),
    overrides: z
      .array(
        z.object({
          itemKey: shortUidString,
          amountInCents: z.number().int().min(0).max(MAX_AMOUNT_IN_CENTS),
        })
      )
      .max(30)
      .optional(),
    acceptedPaymentMethod: z
      .enum(['auto-debit', 'cash', 'e-transfer', 'check', 'bank-transfer'])
      .optional(),
    paymentInstructions: z.string().trim().max(1000).optional(),
  }),

  adjustment: z.object({
    amountInCents: z
      .number()
      .int()
      .min(-MAX_AMOUNT_IN_CENTS)
      .max(MAX_AMOUNT_IN_CENTS)
      .refine((amount) => amount !== 0, 'Adjustment cannot be zero'),
    reason: z.string().trim().min(3).max(500),
  }),

  accountQuery: z.object({
    page: z.coerce.number().int().min(1).optional(),
    limit: z.coerce.number().int().min(1).max(100).optional(),
  }),

  summaryQuery: z.object({
    from: z.coerce.date().optional(),
    to: z.coerce.date().optional(),
  }),
};
