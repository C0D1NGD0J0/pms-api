import { z } from 'zod';
import { EmployeeDepartment } from '@interfaces/profile.interface';
import { ROLE_VALIDATION } from '@shared/constants/roles.constants';
import { isValidPhoneNumber, toE164PhoneNumber } from '@utils/index';

import { SHORT_UID_REGEX, shortUidString, safeString } from '../UtilsValidation';

// Letters in any script (é, ñ, ü, …) plus spaces, hyphens, apostrophes and dots
const PERSON_NAME_REGEX = /^[\p{L}\s\-'.]+$/u;

const dateTimeInput = (message: string) =>
  z
    .string()
    .datetime(message)
    .transform((str) => new Date(str));

/**
 * Staff permissions come from their department, so a staff invite must name one.
 * The form sends employeeInfo top-level; API clients may send it under metadata.
 */
function requireStaffDepartment(
  data: {
    role?: string;
    employeeInfo?: { department?: string };
    metadata?: { employeeInfo?: { department?: string } };
  },
  ctx: z.RefinementCtx
): void {
  if (data.role !== 'staff') return;
  const department = data.employeeInfo?.department ?? data.metadata?.employeeInfo?.department;
  if (!department) {
    ctx.addIssue({
      code: 'custom',
      path: ['employeeInfo', 'department'],
      message: 'Please choose a department for staff members',
    });
  }
}

/**
 * An owner is invited for one unit they own in a building this client manages: the unit is
 * linked to them on acceptance, and facility billing can be switched on at the same time.
 */
const ownerInfoSchema = z
  .object({
    propertyId: shortUidString, // pid
    unitId: shortUidString, // puid
    enableFacilityBilling: z.boolean().optional(),
  })
  .optional();

/** An owner invite must name the unit they own. Same top-level/metadata shapes as staff. */
function requireOwnerUnit(
  data: {
    role?: string;
    ownerInfo?: { propertyId?: string; unitId?: string };
    metadata?: { ownerInfo?: { propertyId?: string; unitId?: string } };
  },
  ctx: z.RefinementCtx
): void {
  if (data.role !== 'owner') return;
  const ownerInfo = data.ownerInfo ?? data.metadata?.ownerInfo;
  if (!ownerInfo?.propertyId || !ownerInfo?.unitId) {
    ctx.addIssue({
      code: 'custom',
      path: ['ownerInfo', 'unitId'],
      message: 'Please choose the property and unit this owner owns',
    });
  }
}

const employeeInfoSchema = z
  .object({
    permissions: z.array(z.string()).optional(),
    // Blank (e.g. a non-staff invite from the form) is treated as not provided
    department: z.preprocess(
      (value) => (value === '' || value === null ? undefined : value),
      z.enum(EmployeeDepartment, { error: 'Please choose a valid department' }).optional()
    ),
    employeeId: z.string().max(50, 'Employee ID must be less than 50 characters').optional(),
    // The supervisor's user uid — the service checks they are an employee of this client
    reportsTo: shortUidString.optional(),
    jobTitle: z.string().max(100, 'Job title must be less than 100 characters').optional(),
    startDate: dateTimeInput('Please provide a valid start date').optional(),
  })
  .optional();

// Define the employer info object schema
const employerInfoObjectSchema = z.object({
  cuid: z.string().optional(), // Track which client invited the tenant
  companyName: z.string().max(200, 'Company name must be less than 200 characters').optional(),
  position: z.string().max(100, 'Position must be less than 100 characters').optional(),
  monthlyIncome: z.number().min(0, 'Monthly income must be positive').optional(),
  contactPerson: z.string().max(100, 'Contact person must be less than 100 characters').optional(),
  companyAddress: z
    .string()
    .max(500, 'Company address must be less than 500 characters')
    .optional(),
  contactEmail: z.string().email('Please provide a valid email address').optional(),
});

const tenantInfoSchema = z
  .object({
    employerInfo: z
      .union([employerInfoObjectSchema, z.array(employerInfoObjectSchema)])
      .transform((val) => (Array.isArray(val) ? val : [val]))
      .optional(),
    activeLeases: z
      .array(
        z.object({
          cuid: safeString.optional(),
          leaseId: safeString.optional(),
        })
      )
      .optional(),
    rentalReferences: z
      .union([
        z.object({
          landlordName: z
            .string()
            .max(100, 'Landlord name must be less than 100 characters')
            .optional(),
          propertyAddress: z
            .string()
            .max(500, 'Address must be less than 500 characters')
            .optional(),
        }),
        z.array(
          z.object({
            landlordName: z
              .string()
              .max(100, 'Landlord name must be less than 100 characters')
              .optional(),
            propertyAddress: z
              .string()
              .max(500, 'Address must be less than 500 characters')
              .optional(),
          })
        ),
      ])
      .transform((val) => (Array.isArray(val) ? val : [val]))
      .optional(),
    pets: z
      .union([
        z.object({
          type: z.string().max(50, 'Pet type must be less than 50 characters').optional(),
          breed: z.string().max(100, 'Breed must be less than 100 characters').optional(),
          isServiceAnimal: z.boolean().optional(),
        }),
        z.array(
          z.object({
            type: z.string().max(50, 'Pet type must be less than 50 characters').optional(),
            breed: z.string().max(100, 'Breed must be less than 100 characters').optional(),
            isServiceAnimal: z.boolean().optional(),
          })
        ),
      ])
      .transform((val) => (Array.isArray(val) ? val : [val]))
      .optional(),
    emergencyContact: z
      .object({
        name: z.string().max(100, 'Name must be less than 100 characters').optional(),
        phone: z.string().max(20, 'Phone must be less than 20 characters').optional(),
        relationship: z.string().max(50, 'Relationship must be less than 50 characters').optional(),
        email: z.string().email('Please provide a valid email address').optional(),
      })
      .optional(),
    backgroundChecks: z
      .array(
        z.object({
          cuid: z.string().optional(),
          status: z.enum(['pending', 'approved', 'failed', 'not_required'], {
            error: 'Invalid background check status',
          }),
          checkedDate: z.date(),
          expiryDate: z.date().optional(),
          notes: z.string().max(500).optional(),
        })
      )
      .optional(),
    propertyId: safeString.pipe(z.string().min(8)).optional(),
    unitId: safeString.pipe(z.string().min(8)).optional(),
  })
  .optional();

const vendorInfoSchema = z
  .object({
    servicesOffered: z
      .object({
        applianceRepair: z.boolean().optional(),
        carpentry: z.boolean().optional(),
        cleaning: z.boolean().optional(),
        electrical: z.boolean().optional(),
        hvac: z.boolean().optional(),
        landscaping: z.boolean().optional(),
        maintenance: z.boolean().optional(),
        other: z.boolean().optional(),
        painting: z.boolean().optional(),
        pestControl: z.boolean().optional(),
        plumbing: z.boolean().optional(),
        roofing: z.boolean().optional(),
        security: z.boolean().optional(),
      })
      .optional(),
    address: z
      .object({
        city: z.string().max(100, 'City must be less than 100 characters').optional(),
        country: z.string().max(100, 'Country must be less than 100 characters').optional(),
        fullAddress: z.string().max(500, 'Full address must be less than 500 characters'),
        postCode: z.string().max(20, 'Post code must be less than 20 characters').optional(),
        state: z.string().max(100, 'State must be less than 100 characters').optional(),
        street: z.string().max(200, 'Street must be less than 200 characters').optional(),
        streetNumber: z
          .string()
          .max(20, 'Street number must be less than 20 characters')
          .optional(),
        unitNumber: z.string().max(20, 'Unit number must be less than 20 characters').optional(),
      })
      .optional(),
    serviceAreas: z
      .object({
        maxDistance: z.union([z.literal(10), z.literal(15), z.literal(25), z.literal(50)], {
          error: 'Max distance must be 10, 15, 25, or 50 km',
        }),
      })
      .optional(),
    insuranceInfo: z
      .object({
        coverageAmount: z.number().positive('Coverage amount must be positive').optional(),
        expirationDate: dateTimeInput('Please provide a valid expiration date').optional(),
        policyNumber: z
          .string()
          .max(100, 'Policy number must be less than 100 characters')
          .optional(),
        provider: z.string().max(100, 'Provider must be less than 100 characters').optional(),
      })
      .optional(),
    contactPerson: z
      .object({
        department: z.string().max(100, 'Department must be less than 100 characters').optional(),
        email: z.string().email('Please provide a valid email address').optional(),
        jobTitle: z.string().max(100, 'Job title must be less than 100 characters'),
        name: z.string().max(100, 'Name must be less than 100 characters'),
        phone: z.string().max(20, 'Phone must be less than 20 characters').optional(),
      })
      .optional(),
    registrationNumber: z
      .string()
      .max(100, 'Registration number must be less than 100 characters')
      .optional(),
    yearsInBusiness: z
      .number()
      .min(0, 'Years in business must be non-negative')
      .max(150, 'Years in business must be realistic')
      .optional(),
    businessType: z.string().max(100, 'Business type must be less than 100 characters').optional(),
    companyName: z.string().max(200, 'Company name must be less than 200 characters').optional(),
    taxId: z.string().max(50, 'Tax ID must be less than 50 characters').optional(),
  })
  .optional();

export const invitationDataSchema = z.object({
  inviteeEmail: z
    .string()
    .email('Please provide a valid email address')
    .max(255, 'Email must be less than 255 characters'),

  role: z.enum(ROLE_VALIDATION.INVITABLE_ROLES, {
    error: 'Please provide a valid role',
  }),

  // vuid of the vendor organisation a team member joins
  linkedVendorUid: z
    .string()
    .trim()
    .optional()
    // Chosen from a dropdown, so a malformed value means the submitted data was altered
    .refine((val) => !val || SHORT_UID_REGEX.test(val), {
      error: (issue) => `Corrupted user data detected (${issue.input})`,
    }),

  personalInfo: z.object({
    firstName: z
      .string()
      .min(2, 'First name must be at least 2 characters')
      .max(50, 'First name must be less than 50 characters')
      .regex(PERSON_NAME_REGEX, 'First name contains invalid characters'),

    lastName: z
      .string()
      .min(2, 'Last name must be at least 2 characters')
      .max(50, 'Last name must be less than 50 characters')
      .regex(PERSON_NAME_REGEX, 'Last name contains invalid characters'),

    phoneNumber: z
      .string()
      .optional()
      .refine(
        (val) => {
          if (!val) return true; // optional field
          return isValidPhoneNumber(val);
        },
        { message: 'Invalid phone number' }
      ),
  }),

  metadata: z
    .object({
      inviteMessage: z
        .string()
        .max(500, 'Invitation message must be less than 500 characters')
        .optional(),

      expectedStartDate: dateTimeInput('Please provide a valid date').optional(),

      employeeInfo: employeeInfoSchema,
      vendorInfo: vendorInfoSchema,
      tenantInfo: tenantInfoSchema,
      ownerInfo: ownerInfoSchema,
    })
    .optional(),

  // The invite form sends role info top-level; InvitationController moves it into metadata
  employeeInfo: employeeInfoSchema,
  vendorInfo: vendorInfoSchema,
  tenantInfo: tenantInfoSchema,
  ownerInfo: ownerInfoSchema,

  status: z
    .enum(['draft', 'pending'], {
      error: 'Status must be either draft or pending',
    })
    .default('pending'),
});

export const validateTokenAndCuidSchema = z.object({
  cuid: z.string().min(12).max(32, 'Invalid cuid format'),
  token: z.string().min(4).max(64, 'Invalid token format'),
});

// Kept separate from invitationDataSchema so the base object can still be .pick()'d
export const sendInvitationSchema = invitationDataSchema.superRefine((data, ctx) => {
  requireStaffDepartment(data, ctx);
  requireOwnerUnit(data, ctx);
});

export const updateInvitationSchema = invitationDataSchema.superRefine((data, ctx) => {
  requireStaffDepartment(data, ctx);
  requireOwnerUnit(data, ctx);
});

const policiesSchema = z.object({
  tos: z.object({
    accepted: z.boolean(),
    acceptedOn: z.date().optional().nullable(),
  }),
  privacy: z.object({
    accepted: z.boolean(),
    acceptedOn: z.date().optional().nullable(),
  }),
  marketing: z.object({
    accepted: z.boolean(),
    acceptedOn: z.date().optional().nullable(),
  }),
});

export const acceptInvitationSchema = z
  .object({
    password: z
      .string()
      .min(8, 'Password must be at least 8 characters')
      .max(15, 'Password must be less than 15 characters')
      .regex(
        /^(?=.*[A-Z])(?=.*\d)[A-Za-z\d@$!%*?&]/,
        'Password must contain at least one uppercase letter, and one number'
      ),
    confirmPassword: z.string().min(8, 'Confirm password must be at least 8 characters'),
    location: z
      .string()
      .min(2, 'Location must be at least 2 characters')
      .max(100, 'Location must be less than 100 characters')
      .optional(),

    timeZone: z.string().min(3, 'Invalid timezone').max(50, 'Invalid timezone').optional(),

    lang: z
      .string()
      .regex(/^[a-z]{2}(-[A-Z]{2})?$/, 'Invalid language code')
      .optional(),

    bio: z.string().max(700, 'Bio must be less than 700 characters').optional(),

    headline: z.string().max(50, 'Headline must be less than 50 characters').optional(),

    policies: policiesSchema.optional(),

    termsAccepted: z.literal(true, {
      error: 'You must accept the terms of service and privacy policy',
    }),
    newsletterOptIn: z.boolean().optional(),

    firstName: z.string().min(2, 'First name must be at least 2 characters').max(50).optional(),
    lastName: z.string().min(2, 'Last name must be at least 2 characters').max(50).optional(),
    consentDate: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/, 'Consent date must be in YYYY-MM-DD format')
      .optional(),
  })
  .refine((data) => data.password === data.confirmPassword, {
    message: 'Passwords do not match',
  })
  .refine(
    (data) => {
      // If marketing is accepted, tos and privacy must be accepted
      if (data.policies?.marketing?.accepted) {
        return data.policies.tos.accepted && data.policies.privacy.accepted;
      }
      return true;
    },
    { message: 'You must accept the Terms of Service and Privacy Policy to opt into marketing' }
  );

export const resendInvitationSchema = z.object({
  customMessage: z.string().max(500, 'Custom message must be less than 500 characters').optional(),
});

export const revokeInvitationSchema = z.object({
  reason: z.string().max(500, 'Reason must be less than 500 characters').optional(),
});

export const getInvitationsQuerySchema = z.object({
  pagination: z
    .object({
      page: z
        .string()
        .regex(/^\d+$/, 'Page must be a positive number')
        .transform((str) => parseInt(str, 10))
        .refine((num) => num > 0, 'Page must be greater than 0')
        .optional(),
      limit: z
        .string()
        .regex(/^\d+$/, 'Limit must be a positive number')
        .transform((str) => parseInt(str, 10))
        .refine((num) => num > 0 && num <= 100, 'Limit must be between 1 and 100')
        .optional(),
      sortBy: z
        .enum(['createdAt', 'inviteeEmail', 'status'], {
          error: 'Invalid sortBy value',
        })
        .optional(),
      order: z
        .enum(['asc', 'desc'], {
          error: 'Invalid sortOrder value',
        })
        .optional(),
    })
    .optional(),
  filter: z
    .object({
      status: z
        .enum(['draft', 'pending', 'accepted', 'expired', 'revoked', 'sent'], {
          error: 'Invalid status value',
        })
        .optional(),
      role: z
        .enum(ROLE_VALIDATION.ALL_ROLES, {
          error: 'Invalid role value',
        })
        .optional(),
    })
    .optional(),
});

export const invitationTokenSchema = z.object({
  token: z.string().min(4, 'Invalid invitation token').max(64, 'Invalid invitation token'),
});

export const iuidSchema = z.object({
  iuid: z.string().min(10, 'Invalid invitation ID').max(255, 'Invalid invitation ID'),
});

export const cuidAndIuidSchema = iuidSchema.merge(validateTokenAndCuidSchema.pick({ cuid: true }));

export const invitationCsvSchema = z
  .object({
    inviteeEmail: z
      .string()
      .email('Please provide a valid email address')
      .max(255, 'Email must be less than 255 characters'),

    role: z.enum(ROLE_VALIDATION.INVITABLE_ROLES, {
      error: 'Please provide a valid role',
    }),

    linkedVendorUid: z
      .string()
      .transform((str, ctx) => {
        // Handle empty strings
        if (!str || str.trim() === '') {
          return undefined;
        }
        const trimmed = str.trim();
        if (!SHORT_UID_REGEX.test(trimmed)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message:
              'linkedVendorUid is not a valid vendor ID. Check the value for typos or extra characters.',
          });
          return z.NEVER;
        }
        return trimmed;
      })
      .optional(),

    firstName: z
      .string()
      .min(2, 'First name must be at least 2 characters')
      .max(50, 'First name must be less than 50 characters')
      .regex(PERSON_NAME_REGEX, 'First name contains invalid characters'),

    lastName: z
      .string()
      .min(2, 'Last name must be at least 2 characters')
      .max(50, 'Last name must be less than 50 characters')
      .regex(PERSON_NAME_REGEX, 'Last name contains invalid characters'),

    phoneNumber: z
      .string()
      .optional()
      .refine(
        (val) => {
          if (!val) return true; // optional field
          return isValidPhoneNumber(val);
        },
        { message: 'Invalid phone number' }
      ),

    status: z
      .enum(['draft', 'pending'], {
        error: 'Status must be either draft or pending',
      })
      .default('pending'),

    inviteMessage: z
      .string()
      .max(500, 'Invitation message must be less than 500 characters')
      .optional(),

    expectedStartDate: z
      .string()
      .transform((str, ctx) => {
        if (!str || str.trim() === '') {
          return undefined;
        }

        const trimmed = str.trim();
        let parsedDate: Date;

        if (/^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}:\d{2})?/.test(trimmed)) {
          parsedDate = new Date(trimmed);
        } else if (/^\d{1,2}\/\d{1,2}\/\d{4}$/.test(trimmed)) {
          parsedDate = new Date(trimmed);
        } else {
          parsedDate = new Date(trimmed);
        }

        if (isNaN(parsedDate.getTime())) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: 'Please provide a valid date (formats: YYYY-MM-DD, MM/DD/YYYY)',
          });
          return z.NEVER;
        }

        return parsedDate;
      })
      .optional(),

    employeeInfo_department: z
      .string()
      .transform((str, ctx) => {
        if (!str || str.trim() === '') {
          return undefined;
        }
        const trimmed = str.trim().toLowerCase();
        // Map string values to enum values
        const departmentMap: Record<string, EmployeeDepartment> = {
          maintenance: EmployeeDepartment.MAINTENANCE,
          operations: EmployeeDepartment.OPERATIONS,
          accounting: EmployeeDepartment.ACCOUNTING,
          management: EmployeeDepartment.MANAGEMENT,
          other: EmployeeDepartment.OTHER,
          security: EmployeeDepartment.SECURITY,
        };

        const department = departmentMap[trimmed];
        if (!department) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `Invalid department. Must be one of: ${Object.keys(departmentMap).join(', ')}`,
          });
          return z.NEVER;
        }
        return department;
      })
      .optional(),
    employeeInfo_jobTitle: z
      .string()
      .transform((str) => (str && str.trim() !== '' ? str : undefined))
      .optional(),
    employeeInfo_employeeId: z
      .string()
      .transform((str) => (str && str.trim() !== '' ? str : undefined))
      .optional(),
    employeeInfo_reportsTo: z
      .string()
      .transform((str, ctx) => {
        const trimmed = str?.trim();
        if (!trimmed) return undefined;
        if (!SHORT_UID_REGEX.test(trimmed)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message:
              'Reports To is not a valid supervisor ID. Check the value for typos or extra characters.',
          });
          return z.NEVER;
        }
        return trimmed;
      })
      .optional(),
    employeeInfo_startDate: z
      .string()
      .transform((str, ctx) => {
        if (!str || str.trim() === '') {
          return undefined;
        }
        const date = new Date(str);
        if (isNaN(date.getTime())) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: 'Please provide a valid start date',
          });
          return z.NEVER;
        }
        return date;
      })
      .optional(),

    // Vendor Info fields
    vendorInfo_companyName: z
      .string()
      .transform((str) => (str && str.trim() !== '' ? str : undefined))
      .optional(),
    vendorInfo_businessType: z
      .string()
      .transform((str) => (str && str.trim() !== '' ? str : undefined))
      .optional(),
    vendorInfo_taxId: z
      .string()
      .transform((str) => (str && str.trim() !== '' ? str : undefined))
      .optional(),
    vendorInfo_registrationNumber: z
      .string()
      .transform((str) => (str && str.trim() !== '' ? str : undefined))
      .optional(),
    vendorInfo_yearsInBusiness: z
      .string()
      .transform((str, ctx) => {
        if (!str || str.trim() === '') return undefined;
        const num = parseInt(str, 10);
        if (isNaN(num) || num < 0 || num > 150) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: 'Years in business must be between 0 and 150',
          });
          return z.NEVER;
        }
        return num;
      })
      .optional(),
    vendorInfo_contactPerson_name: z
      .string()
      .transform((str) => (str && str.trim() !== '' ? str : undefined))
      .optional(),
    vendorInfo_contactPerson_jobTitle: z
      .string()
      .transform((str) => (str && str.trim() !== '' ? str : undefined))
      .optional(),
    vendorInfo_contactPerson_email: z
      .string()
      .transform((str, ctx) => {
        if (!str || str.trim() === '') {
          return undefined;
        }
        // Validate email format
        const trimmed = str.trim();
        const emailSchema = z.string().email();
        const result = emailSchema.safeParse(trimmed);
        if (!result.success) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: 'Please provide a valid contact person email',
          });
          return z.NEVER;
        }
        return trimmed;
      })
      .optional(),
    vendorInfo_contactPerson_phone: z
      .string()
      .optional()
      .refine(
        (val) => {
          if (!val || val.trim() === '') return true; // optional field
          return isValidPhoneNumber(val);
        },
        { message: 'Invalid vendor contact phone number' }
      ),

    // Tenant Info fields
    tenantInfo_employerCompanyName: z
      .string()
      .transform((str) => (str && str.trim() !== '' ? str : undefined))
      .optional(),
    tenantInfo_employerPosition: z
      .string()
      .transform((str) => (str && str.trim() !== '' ? str : undefined))
      .optional(),
    tenantInfo_employerMonthlyIncome: z
      .string()
      .transform((str, ctx) => {
        if (!str || str.trim() === '') return undefined;
        const num = parseFloat(str);
        if (isNaN(num) || num < 0) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: 'Monthly income must be a positive number',
          });
          return z.NEVER;
        }
        return num;
      })
      .optional(),
    tenantInfo_employerContactPerson: z
      .string()
      .transform((str) => (str && str.trim() !== '' ? str : undefined))
      .optional(),
    tenantInfo_employerCompanyAddress: z
      .string()
      .transform((str) => (str && str.trim() !== '' ? str : undefined))
      .optional(),
    tenantInfo_employerContactEmail: z
      .string()
      .transform((str, ctx) => {
        if (!str || str.trim() === '') {
          return undefined;
        }
        const trimmed = str.trim();
        const emailSchema = z.string().email();
        const result = emailSchema.safeParse(trimmed);
        if (!result.success) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: 'Please provide a valid employer contact email',
          });
          return z.NEVER;
        }
        return trimmed;
      })
      .optional(),
    tenantInfo_emergencyContactName: z
      .string()
      .transform((str) => (str && str.trim() !== '' ? str : undefined))
      .optional(),
    tenantInfo_emergencyContactPhone: z
      .string()
      .optional()
      .refine((val) => !val || val.trim() === '' || isValidPhoneNumber(val), {
        message: 'Invalid emergency contact phone number',
      })
      .transform((val) => (val && val.trim() !== '' ? val : undefined)),
    tenantInfo_emergencyContactRelationship: z
      .string()
      .transform((str) => (str && str.trim() !== '' ? str : undefined))
      .optional(),
    tenantInfo_emergencyContactEmail: z
      .string()
      .transform((str, ctx) => {
        if (!str || str.trim() === '') {
          return undefined;
        }
        const trimmed = str.trim();
        const emailSchema = z.string().email();
        const result = emailSchema.safeParse(trimmed);
        if (!result.success) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: 'Please provide a valid emergency contact email',
          });
          return z.NEVER;
        }
        return trimmed;
      })
      .optional(),

    cuid: z.string().optional(),
  })
  .superRefine((data, ctx) => {
    // Owners are invited one at a time from the form, where the PM picks their unit
    if (data.role === 'owner') {
      ctx.addIssue({
        code: 'custom',
        path: ['role'],
        message: 'Owners cannot be invited by CSV. Invite them from the form and pick their unit.',
      });
    }
    // Staff permissions come from their department, so every staff row must name one
    if (data.role === 'staff' && !data.employeeInfo_department) {
      ctx.addIssue({
        code: 'custom',
        path: ['employeeInfo_department'],
        message: 'Department is required for staff members',
      });
    }
  })
  .transform((data) => {
    // Build employeeInfo if any employee fields are provided
    const employeeInfo =
      data.employeeInfo_department ||
      data.employeeInfo_jobTitle ||
      data.employeeInfo_employeeId ||
      data.employeeInfo_reportsTo ||
      data.employeeInfo_startDate
        ? {
            department: data.employeeInfo_department,
            jobTitle: data.employeeInfo_jobTitle,
            employeeId: data.employeeInfo_employeeId,
            reportsTo: data.employeeInfo_reportsTo,
            startDate: data.employeeInfo_startDate,
          }
        : undefined;

    // Build tenantInfo if any tenant fields are provided
    const tenantInfo =
      data.role === 'tenant' &&
      (data.tenantInfo_employerCompanyName ||
        data.tenantInfo_employerPosition ||
        data.tenantInfo_employerMonthlyIncome ||
        data.tenantInfo_employerContactPerson ||
        data.tenantInfo_employerCompanyAddress ||
        data.tenantInfo_employerContactEmail ||
        data.tenantInfo_emergencyContactName ||
        data.tenantInfo_emergencyContactPhone ||
        data.tenantInfo_emergencyContactRelationship ||
        data.tenantInfo_emergencyContactEmail)
        ? {
            employerInfo:
              data.tenantInfo_employerCompanyName ||
              data.tenantInfo_employerPosition ||
              data.tenantInfo_employerMonthlyIncome ||
              data.tenantInfo_employerContactPerson ||
              data.tenantInfo_employerCompanyAddress ||
              data.tenantInfo_employerContactEmail
                ? [
                    {
                      cuid: data.cuid, // Will be populated by the service
                      companyName: data.tenantInfo_employerCompanyName,
                      position: data.tenantInfo_employerPosition,
                      monthlyIncome: data.tenantInfo_employerMonthlyIncome,
                      contactPerson: data.tenantInfo_employerContactPerson,
                      companyAddress: data.tenantInfo_employerCompanyAddress,
                      contactEmail: data.tenantInfo_employerContactEmail,
                    },
                  ]
                : undefined,
            emergencyContact:
              data.tenantInfo_emergencyContactName ||
              data.tenantInfo_emergencyContactPhone ||
              data.tenantInfo_emergencyContactRelationship ||
              data.tenantInfo_emergencyContactEmail
                ? {
                    name: data.tenantInfo_emergencyContactName,
                    phone: toE164PhoneNumber(data.tenantInfo_emergencyContactPhone),
                    relationship: data.tenantInfo_emergencyContactRelationship,
                    email: data.tenantInfo_emergencyContactEmail,
                  }
                : undefined,
          }
        : undefined;

    // Determine if this is a primary vendor (has business data) or team member (linkedVendorUid without business data)
    const isPrimaryVendor = Boolean(data.role === 'vendor' && data.vendorInfo_companyName);
    const isVendorTeamMember = Boolean(
      data.role === 'vendor' && data.linkedVendorUid && !data.vendorInfo_companyName
    );

    // Build vendor data for primary vendor creation
    const vendorEntityData =
      isPrimaryVendor && data.vendorInfo_companyName
        ? {
            companyName: data.vendorInfo_companyName as string,
            businessType: data.vendorInfo_businessType || 'professional_services',
            taxId: data.vendorInfo_taxId,
            registrationNumber: data.vendorInfo_registrationNumber,
            yearsInBusiness: data.vendorInfo_yearsInBusiness || 0,
            contactPerson:
              data.vendorInfo_contactPerson_name || data.vendorInfo_contactPerson_email
                ? {
                    name:
                      data.vendorInfo_contactPerson_name || data.firstName + ' ' + data.lastName,
                    jobTitle: data.vendorInfo_contactPerson_jobTitle || 'Owner',
                    email: data.vendorInfo_contactPerson_email || data.inviteeEmail,
                    phone: toE164PhoneNumber(
                      data.vendorInfo_contactPerson_phone || data.phoneNumber
                    ),
                  }
                : {
                    name: data.firstName + ' ' + data.lastName,
                    jobTitle: 'Owner',
                    email: data.inviteeEmail,
                    phone: toE164PhoneNumber(data.phoneNumber) || '',
                  },
          }
        : undefined;

    // Same shape as the single-invite form: a primary vendor's business details sit flat in
    // metadata.vendorInfo, which is what invitation acceptance reads to create the vendor.
    // (The Invitation model has no other vendor fields — anything else is dropped on save.)
    const vendorInfo =
      data.role === 'vendor'
        ? {
            isLinkedAccount: Boolean(isVendorTeamMember),
            // Team members join an existing vendor organisation by its vuid
            linkedVendorUid: isVendorTeamMember ? data.linkedVendorUid : undefined,
            ...(vendorEntityData ?? {}),
          }
        : undefined;

    return {
      inviteeEmail: data.inviteeEmail,
      role: data.role,
      status: data.status,
      linkedVendorUid: data.linkedVendorUid,
      personalInfo: {
        firstName: data.firstName,
        lastName: data.lastName,
        phoneNumber: toE164PhoneNumber(data.phoneNumber),
      },
      metadata: {
        inviteMessage: data.inviteMessage,
        expectedStartDate: data.expectedStartDate,
        employeeInfo,
        vendorInfo,
        tenantInfo,
      },
    };
  });

export const processPendingQuerySchema = z.object({
  timeline: z
    .enum(['24h', '48h', '72h', '7d'], {
      error: 'Timeline must be one of: 24h, 48h, 72h, 7d',
    })
    .optional(),

  role: z
    .enum(ROLE_VALIDATION.ALL_ROLES, {
      error: 'Invalid role value',
    })
    .optional(),

  limit: z
    .string()
    .regex(/^\d+$/, 'Limit must be a positive number')
    .transform((str) => parseInt(str, 10))
    .refine((num) => num > 0 && num <= 100, 'Limit must be between 1 and 100')
    .optional(),

  dry_run: z
    .string()
    .transform((str) => str.toLowerCase() === 'true')
    .optional(),
});
