import { z } from 'zod';
import dayjs from 'dayjs';
import { User } from '@models/index';
import type { UserDAO } from '@dao/userDAO';
import { IUserRelationshipsEnum } from '@interfaces/user.interface';
import { ROLE_VALIDATION } from '@shared/constants/roles.constants';
import { isValidPhoneNumber, toE164PhoneNumber, isValidLocation } from '@utils/index';

const isEmailAvailable = async (email: string) => {
  const { container } = await import('@di/setup');
  const { userDAO }: { userDAO: UserDAO } = container.cradle;
  return !(await userDAO.isEmailTaken(email));
};

export const UserSignupSchema = z
  .object({
    firstName: z
      .string()
      .min(2, 'First name must be at least 2 characters')
      .max(25, 'First name must be at most 25 characters'),
    lastName: z
      .string()
      .min(2, 'Last name must be at least 2 characters')
      .max(25, 'Last name must be at most 25 characters'),
    email: z
      .string()
      .email('Invalid email address')
      .refine(isEmailAvailable, { message: 'Email already in use.' }),
    password: z
      .string()
      .min(8, 'Password must be at least 8 characters')
      .max(15, 'Password must be less than 15 characters')
      .regex(
        /^(?=.*[A-Z])(?=.*\d)[A-Za-z\d@$!%*?&]/,
        'Password must contain at least one uppercase letter, and one number'
      ),
    location: z
      .string()
      .min(2, 'Location must be at least 2 characters')
      .max(100, 'Location must be at most 100 characters')
      .refine((location) => isValidLocation(location), {
        message: 'Please enter a valid city or country',
      }),
    phoneNumber: z
      .string()
      .trim()
      .optional()
      .refine((val) => !val || isValidPhoneNumber(val), {
        message: 'Please provide a valid phone number with its international prefix',
      })
      .transform((val) => toE164PhoneNumber(val)),
    // Honeypot: the signup form hides this field from people, so only bots fill it in
    website: z.string().max(0, 'Unable to complete signup.').optional(),
    // validateRequest replaces req.body with the parsed result, so every field signup reads
    // must be declared here or it is silently dropped
    displayName: z
      .string()
      .trim()
      .min(2, 'Display name must be at least 2 characters')
      .max(45, 'Display name must be at most 45 characters'),
    termsAccepted: z.literal(true, {
      error: 'You must accept the terms of service and privacy policy',
    }),
    accountType: z
      .object({
        planId: z.string(),
        lookUpKey: z.string().optional(),
        category: z.enum(['business', 'individual'], {
          message: 'Account category must be either "business" or "individual"',
        }),
        isEnterpriseAccount: z.boolean().optional(), // Will be derived from category
        planName: z.enum(['essential', 'growth', 'portfolio', 'enterprise'], {
          message: 'Invalid plan name provided.',
        }),
        billingInterval: z.enum(['monthly', 'annual'], {
          message: 'Invalid billing interval. Must be either monthly or annual',
        }),
      })
      .refine(
        (data) => {
          // Essential plan (free) doesn't need a valid Stripe price ID
          if (data.planName === 'essential') {
            return true;
          }
          // Paid plans must have a valid Stripe price ID
          return /^price_[a-zA-Z0-9]{14,}$/.test(data.planId);
        },
        {
          message: 'Invalid Stripe price ID format for paid plan. Must follow pattern: price_xxxxx',
          path: ['planId'],
        }
      ),
    cpassword: z.string().min(8, 'Confirm password must be at least 8 characters'),
    lang: z.string().optional(),
    timeZone: z.string().optional(),
    companyProfile: z
      .object({
        website: z.string().url('Invalid URL provided.').optional().or(z.literal('')),
        tradingName: z.string().min(2, 'Company name is required'),
        companyEmail: z.string().email('Invalid company email').optional(),
        companyPhone: z
          .string()
          .optional()
          .refine(
            (val) => {
              if (!val) return true; // Allow empty
              return isValidPhoneNumber(val);
            },
            { message: 'Invalid company phone number' }
          ),
        legalEntityName: z.string().min(2, 'Legal entity name is required'),
        companyAddress: z.string().trim().min(5, 'Company address is required'),
        contactInfo: z
          .object({
            email: z.string().email('Invalid company email'),
            address: z.string().min(1, 'Company address is required'),
            phoneNumber: z.string().min(1, 'Company phone number is required'),
            contactPerson: z.string().min(1, 'Contact person is required'),
          })
          .optional(),
        registrationNumber: z.string().min(1, 'Business registration number is required'),
      })
      .partial()
      .optional(),
  })
  .superRefine((data, ctx) => {
    // The signup service derives isEnterpriseAccount from category, so check both
    const isBusinessAccount =
      data.accountType.category === 'business' || data.accountType.isEnterpriseAccount;
    if (isBusinessAccount) {
      if (!data.companyProfile) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'Company profile is required for business accounts',
          path: ['companyProfile'],
        });
        return;
      }

      if (!data.companyProfile.tradingName) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'Company name is required for business accounts',
          path: ['companyProfile', 'tradingName'],
        });
      }

      if (!data.companyProfile.legalEntityName) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'Legal entity name is required for business accounts',
          path: ['companyProfile', 'legalEntityName'],
        });
      }

      if (!data.companyProfile.companyAddress) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'Company address is required for business accounts',
          path: ['companyProfile', 'companyAddress'],
        });
      }
    }
    if (data.password !== data.cpassword) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Passwords do not match',
      });
    }
  });

export const InviteUserSignupSchema = z.object({
  cuid: z.string(),
  firstName: z.string().min(2, 'First name must be at least 2 characters'),
  lastName: z.string().min(2, 'Last name must be at least 2 characters'),
  email: z.string().email('Invalid email address'),
  password: z.string().min(6, 'Password must be at least 6 characters'),
  phoneNumber: z.string().optional(),
  location: z.string().optional(),
  userType: z.enum(ROLE_VALIDATION.ALL_ROLES),
  emergencyContact: z
    .object({
      name: z.string(),
      email: z.string().email('Invalid emergency contact email').optional(),
      phoneNumber: z.string(),
      relationship: z.enum(Object.values(IUserRelationshipsEnum) as [string, ...string[]]),
    })
    .optional(),
});

export const ClientUpdateSchema = z.object({
  companyName: z.string(),
  legalEntityName: z.string(),
  contactInfo: z
    .object({
      email: z.string().email('Invalid company email'),
      address: z.string(),
      phoneNumber: z.string(),
      contactPerson: z.string(),
    })
    .optional(),
  businessRegistrationNumber: z.string(),
  userId: z.string().optional(),
  admin: z.string().optional(),
  subscription: z.string().optional(),
});

export const AccountActivationSchema = z.object({
  t: z
    .string()
    .max(64, {
      message: 'Invalid token provided',
    })
    .refine(
      async (token: string) => {
        try {
          const user = await User.findOne({ activationToken: token });
          if (!user || dayjs().isAfter(dayjs(user.activationTokenExpiresAt))) {
            return false;
          }
          return true;
        } catch (error) {
          console.error('Error validating activation token', error);
          return false;
        }
      },
      {
        message: 'Token is invalid or has expired',
      }
    ),
});

export const EmailChangeTokenSchema = z.object({
  t: z
    .string()
    .trim()
    .regex(/^[a-f0-9]{64}$/, { message: 'Invalid token provided' }),
});

export const ConsentBodySchema = z.object({
  firstName: z
    .string({ message: 'First name is required' })
    .min(1, { message: 'First name is required' })
    .max(50, { message: 'First name must be 50 characters or fewer' }),
  lastName: z
    .string({ message: 'Last name is required' })
    .min(1, { message: 'Last name is required' })
    .max(50, { message: 'Last name must be 50 characters or fewer' }),
  consentDate: z
    .string({ message: 'Consent date is required' })
    .refine((val) => dayjs(val, 'YYYY-MM-DD', true).isValid(), {
      message: 'Invalid date format (expected YYYY-MM-DD)',
    })
    .refine((val) => dayjs(val).isSame(dayjs(), 'day'), {
      message: "Consent date must be today's date",
    }),
});

export const ForgotPasswordSchema = z.object({
  email: z
    .string({ message: "Email can't be blank" })
    .email({ message: 'Invalid email format.' })
    .refine(
      async (email) => {
        try {
          const user = await User.findOne({ email });
          if (!user) {
            return false;
          }
          return true;
        } catch (error) {
          console.error('Error validating forgot password email', error);
          return false;
        }
      },
      {
        message: 'Invalid email address provided.',
      }
    ),
});

// No account lookup here: the service answers the same either way, so the form can't be used
// to find out which emails have accounts
export const ResendActivationSchema = z.object({
  email: z.string({ message: "Email can't be blank" }).email({ message: 'Invalid email format.' }),
});

export const ResetPasswordSchema = z.object({
  resetToken: z.string({ message: 'Invalid url, token missing.' }).refine(
    async (token) => {
      try {
        const user = await User.findOne({
          passwordResetToken: token,
          passwordResetTokenExpiresAt: { $gt: new Date() },
        });
        if (!user) {
          return false;
        }
        return true;
      } catch (error) {
        console.error('Error validating password reset token', error);
        return false;
      }
    },
    {
      message: 'Password reset token is invalid or has expired',
    }
  ),
  password: z
    .string()
    .nonempty({ message: "Password field can't be blank" })
    .min(6, { message: 'Password must be at least 6 characters long.' })
    .max(15, { message: 'Password must be no longer than 15 characters.' }),
});

export const LoginSchema = z.object({
  email: z
    .string({ message: "Email field can't be blank." })
    .email({ message: 'Invalid email format.' }),
  password: z
    .string()
    .min(6, { message: 'Password must be at least 6 characters long.' })
    .max(20, { message: 'Invalid password value provided.' })
    .optional(),
  otp: z.string().length(6, { message: 'Verification code must be 6 digits.' }).optional(),
  requestOtp: z.boolean().optional(),
  rememberMe: z.boolean().optional(),
});

export const PasskeyRegVerifySchema = z.object({
  friendlyName: z
    .string({ message: 'A name for this passkey is required.' })
    .min(1, { message: 'Passkey name is required.' })
    .max(100, { message: 'Passkey name must be 100 characters or fewer.' }),
  registrationResponse: z.record(z.string(), z.unknown()),
});

export const PasskeyDiscoverableVerifySchema = z.object({
  sessionId: z.string({ message: 'Session ID is required.' }).min(1),
  passkeyResponse: z.record(z.string(), z.unknown()),
  rememberMe: z.boolean().optional(),
});

export const PasskeyDeleteSchema = z.object({
  credentialId: z.string({ message: 'Credential ID is required.' }).min(1),
  password: z
    .string({ message: 'Password confirmation required.' })
    .min(6, { message: 'Password must be at least 6 characters.' }),
});

export const TenantSchema = z.object({
  cuid: z.string(),
  user: z.string(),
  managedBy: z.string(),
  activationCode: z.string().optional(),
  rentalHistory: z.array(z.string()).optional(),
  paymentRecords: z.array(z.string()).optional(),
  leaseAgreements: z.array(z.string()).optional(),
  activeLeaseAgreement: z.string().optional(),
  maintenanceRequests: z.array(z.string()).optional(),
});

export const completeOnboardingSchema = z
  .object({
    // Optional: users who joined by invitation already accepted these while accepting it
    policies: z
      .object({
        tos: z.object({
          accepted: z.literal(true, { message: 'You must accept the Terms of Service' }),
        }),
        privacy: z.object({
          accepted: z.literal(true, { message: 'You must accept the Privacy Policy' }),
        }),
        marketing: z.object({ accepted: z.boolean() }),
      })
      .optional(),
    newPassword: z
      .string()
      .min(8, 'Password must be at least 8 characters')
      .max(15, 'Password must be at most 15 characters')
      .regex(
        /^(?=.*[A-Z])(?=.*\d)/,
        'Password must contain at least one uppercase letter and one number'
      )
      .optional(),
    confirmPassword: z.string().optional(),
    lang: z
      .string()
      .regex(/^[a-z]{2}(-[A-Z]{2})?$/, 'Invalid language code')
      .optional(),
    timeZone: z.string().min(3).max(50).optional(),
    location: z.string().min(2).max(100).optional(),
  })
  .refine((d) => !d.newPassword || d.newPassword === d.confirmPassword, {
    message: 'Passwords do not match',
    path: ['confirmPassword'],
  });

// An owner's second account, for properties in the other market; it shares the current plan
export const AddLinkedAccountSchema = z.object({
  displayName: z.string().trim().min(2).max(100),
  location: z.string().trim().min(2).max(200),
});

export const SwitchClientAccountSchema = z.object({
  clientId: z.string({ message: 'clientId is required' }).min(1, 'clientId cannot be empty'),
});

export const SetupPaymentIntentSchema = z.object({
  returnUrl: z.string({ message: 'returnUrl is required' }).url('returnUrl must be a valid URL'),
  cancelUrl: z.string({ message: 'cancelUrl is required' }).url('cancelUrl must be a valid URL'),
  paymentMethodType: z.enum(['bank', 'card']).optional().default('bank'),
});

export const ClientSchema = z.object({
  admin: z.string(),
  accountType: z.object({
    planId: z.string(),
    name: z.string(),
    isEnterpriseAccount: z.boolean(),
  }),
  subscription: z.string().nullable(),
  enterpriseProfile: z
    .object({
      companyName: z.string(),
      legalEntityName: z.string(),
      contactInfo: z
        .object({
          email: z.string().email('Invalid company email'),
          address: z.string(),
          phoneNumber: z.string(),
          contactPerson: z.string(),
        })
        .optional(),
      businessRegistrationNumber: z.string(),
    })
    .optional(),
});

export const ChangePasswordSchema = z.object({
  currentPassword: z.string().min(1, 'Current password is required'),
  newPassword: z
    .string()
    .min(8, 'New password must be at least 8 characters')
    .max(15, 'New password must be less than 15 characters')
    .regex(
      /^(?=.*[A-Z])(?=.*\d)/,
      'New password must contain at least one uppercase letter and one number'
    ),
});

export const FeedbackSchema = z.object({
  category: z.enum(['general', 'bug', 'improvement', 'feature_request']),
  message: z.string().trim().min(10, 'Feedback must be at least 10 characters').max(1000),
  rating: z.number().int().min(1).max(5).optional(),
});
