import { Document, Types } from 'mongoose';
import { IUserRoleType } from '@shared/constants/roles.constants';

import { PaymentProcessorProvider } from './paymentProcessor.interface';
import { IClientUserConnections, ICompanyProfile } from './client.interface';
import { ISubscriptionEntitlements, ISubscriptionStatus, PlanName } from './subscription.interface';
import {
  EmployeeDepartment,
  IProfileDocument,
  IEmployeeInfo,
  IGDPRSettings,
  IVendorInfo,
  ITenantInfo,
} from './profile.interface';

export enum IUserRelationshipsEnum {
  parents = 'parents',
  sibling = 'sibling',
  spouse = 'spouse',
  child = 'child',
  other = 'other',
}

export interface ICurrentUser {
  /**
   * Subscription details — only populated for PM roles (super-admin, admin, manager, staff).
   * Contains plan info, raw entitlements, and paymentFlow (billing state).
   *
   * Note: `entitlements` here are the raw plan flags from `platform.config.json`.
   * For feature gating, the frontend uses the dedicated entitlements endpoint.
   */
  subscription?: {
    plan: {
      name: PlanName;
      status: ISubscriptionStatus;
      billingInterval: 'monthly' | 'annual';
    };
    /** Plan feature flags from platform.config.json — overlaid at login by auth.service */
    entitlements: ISubscriptionEntitlements['entitlements'];
    /**
     * Computed billing state (not stored in DB — derived by aggregation pipeline).
     * Drives the frontend's onboarding/payment redirect logic.
     * - `requiresPayment: true` + `reason: 'expired'` → endDate has passed
     * - `requiresPayment: true` + `reason: 'pending_signup'` → no Stripe subscription yet
     * - `requiresPayment: true` + `reason: 'grace_period'` → pending downgrade
     */
    paymentFlow: {
      requiresPayment: boolean;
      reason: 'pending_signup' | 'expired' | 'grace_period' | null;
      gracePeriodEndsAt: Date | null;
      daysUntilDowngrade: number | null;
    };
  };

  /** Active client context — always present */
  client: {
    clientSettings?: any;
    tenantFeatures?: import('@interfaces/client.interface').ITenantFeatureSettings;
    // PM's facility wallet on/off (plan entitlement is separate, in clientEntitlements)
    facilityWalletEnabled?: boolean;
    suspension?: import('@interfaces/client.interface').IClientSuspension;
    cuid: string;
    displayname: string;
    linkedVendorUid?: string;
    role: IUserRoleType;
    isVerified: boolean;
    /** True when the user hasn't completed initial setup (consent, profile, etc.) */
    requiresOnboarding?: boolean;
    vendorPayoutMode?: 'express' | 'platform_hold';
    isFormerTenant?: boolean;
  };

  /** Vendor-specific info — only populated for vendor role */
  vendorInfo?: {
    vendorId?: string;
    vuid?: string;
    linkedVendorUid?: string;
    isPrimaryVendor?: boolean;
    isLinkedAccount?: boolean;
    payoutAccount?: {
      isSetup: boolean;
      payoutsEnabled: boolean;
      chargesEnabled: boolean;
    };
  };

  /** Payout account status (Stripe Connect or Paystack) — only for super-admin with a payment processor */
  paymentProcessor?: {
    provider: PaymentProcessorProvider;
    isSetup: boolean;
    chargesEnabled: boolean;
    payoutsEnabled: boolean;
    needsOnboarding: boolean;
    onboardedAt: Date | null;
  };

  /** Tenant-specific info — only populated for tenant role */
  tenantInfo?: {
    hasActiveLease?: boolean;
    backgroundCheckStatus?: string;
    activeLease?: Record<string, any> | null;
    employerInfo?: Array<Record<string, any>>;
  };

  /** Employee info — only populated for admin/manager/staff roles */
  employeeInfo?: {
    department?: EmployeeDepartment;
    jobTitle?: string;
    employeeId?: string;
    startDate?: Date;
  };

  preferences: {
    lang?: string;
    theme?: ThemePreference;
    timezone?: string;
  };

  /** All client connections for this user (for account switching) */
  clients: IClientUserConnections[];
  fullname: string | null;
  /** Resolved permissions array — stripped from /me response, used internally by middleware */
  permissions: string[];
  gdpr?: IGDPRSettings;
  displayName: string;
  /** S3 key of the avatar; /me signs it into avatarUrl and doesn't send it */
  avatarKey?: string;
  avatarUrl: string;
  isActive: boolean;
  email: string;
  /** User MongoDB _id */
  sub: string;
  /** User unique ID (UIDXXXXX format) */
  uid: string;
}

export interface IVendorDetailInfo {
  address?: {
    fullAddress: string;
    street: string;
    city: string;
    state: string;
    country: string;
    postCode: string;
  };
  insuranceInfo: {
    coverageAmount: number;
    expirationDate: Date | null;
    policyNumber: string;
    provider: string;
  };
  contactPerson: {
    jobTitle: string;
    phone: string;
  } & Pick<IBaseContactInfo, 'name' | 'email'>;
  stats: {
    responseTime: string;
    completedJobs: number;
    activeJobs: number;
  } & IBaseStats;
  payoutAccount?: {
    isSetup: boolean;
    payoutsEnabled: boolean;
    chargesEnabled: boolean;
  };
  serviceAreas: {
    maxDistance: number;
  };
  servicesOffered: Record<string, any>;
  linkedUsers?: ILinkedVendorUser[];
  linkedVendorUid: string | null;
  registrationNumber: string;
  isLinkedAccount: boolean;
  isPrimaryVendor: boolean;
  yearsInBusiness: number;
  businessType: string;
  companyName: string;
  tags: string[];
  taxId: string;
  vuid: string;
}

export interface IClientTenantDetails {
  profile: {
    pendingEmail?: string | null;
    userType: 'tenant';
    location?: string;
    dob?: Date | string | null;
    headline?: string;
    bio?: string;
    settings?: Record<string, any>;
    policies?: Record<string, any>;
  } & Pick<
    IBaseUserProfile,
    | 'firstName'
    | 'lastName'
    | 'fullName'
    | 'displayName'
    | 'avatar'
    | 'phoneNumber'
    | 'email'
    | 'roles'
    | 'uid'
    | 'id'
    | 'isActive'
  >;
  tenantMetrics?: {
    onTimePaymentRate: number;
    averagePaymentDelay: number;
    totalMaintenanceRequests: number;
    currentRentStatus: RentStatus;
    daysCurrentLease: number;
    totalRentPaid: number;
    /** Currency of the amounts above (the tenant's lease currency) */
    currency?: string;
  };
  tenantInfo: ITenantInfo;
  isFormerTenant: boolean;
  status: UserStatus;
  userType: 'tenant';
  joinedDate: Date;
  roles: string[];
}

export interface IEmployeeDetailInfo {
  stats: {
    propertiesManaged: number;
    tasksCompleted: number;
    unitsManaged: number;
    activeTasks: number;
  };
  emergencyContact: {
    relationship: string;
    phone: string;
  } & Pick<IBaseContactInfo, 'name'>;
  officeInfo: {
    workHours: string;
    address: string;
    city: string;
  };
  hireDate: Date | string;
  employmentType: string;
  directManager: string;
  supervisorUid: string;
  department: string;
  employeeId: string;
  position: string;
  skills: string[];
  tags: string[];
  tenure: string;
}

export interface IUserDetailResponse {
  profile: Pick<
    IBaseUserProfile,
    | 'firstName'
    | 'lastName'
    | 'fullName'
    | 'avatar'
    | 'email'
    | 'phoneNumber'
    | 'roles'
    | 'uid'
    | 'id'
    | 'isActive'
  > & {
    contact: Pick<IBaseContactInfo, 'email'> & { phone: string };
    pendingEmail?: string | null;
    userType: UserType;
    about: string;
  };
  employeeInfo?: IEmployeeDetailInfo;
  tenantInfo?: ITenantDetailInfo;
  vendorInfo?: IVendorDetailInfo;
  status: UserStatus;
}

export interface ITenantStats {
  backgroundCheckDistribution: {
    notRequired: number;
    approved: number;
    pending: number;
    failed: number;
  };
  distributionByProperty: Array<{
    propertyId: string;
    propertyName: string;
    tenantCount: number;
  }>;
  rentStatus: {
    overdue: number;
    current: number;
    late: number;
  };
  expiredLeases: number;
  pendingLeases: number;
  occupancyRate: number;
  activeLeases: number;
  averageRent: number;
  total: number;
}

export interface ITenantFilterOptions extends IUserFilterOptions {
  connectionStatus?: 'connected' | 'disconnected' | 'all'; // Filter by connection status
  backgroundCheckStatus?: BackgroundCheckStatus;
  moveInDateRange?: { start: Date; end: Date };
  leaseStatus?: LeaseStatusType;
  rentStatus?: RentStatus;
  propertyId?: string;
  userIds?: string[]; // Restrict to these tenant user ids (staff limited to assigned properties)
  unitType?: string;
}

export interface IUser {
  passwordResetTokenExpiresAt: Date | number | null;
  activationTokenExpiresAt: Date | number | null;
  emailChangeTokenExpiresAt?: Date | null;
  passkeys?: IPasskeyCredential[];
  emailChangeRequestedBy?: string;
  passwordResetToken?: string;
  emailChangeToken?: string;
  activationToken?: string;
  consent?: IUserConsent;
  pendingEmail?: string;
  password: string;
  email: string;
}

export interface IUserDocument extends Document, IUser {
  validatePassword: (pwd1: string) => Promise<boolean>;
  cuids: IClientUserConnections[];
  profile?: IProfileDocument; // virtual property
  deletedAt: Date | null;
  _id: Types.ObjectId;
  activecuid: string; // active cuid
  fullname?: string; // virtual property
  isActive: boolean;
  createdAt: Date;
  updatedAt: Date;
  uid: string;
  id: string;
}

export interface FilteredUser
  extends Pick<IUserDocument, 'uid' | 'email' | 'isActive' | 'createdAt'> {
  vendorInfo?: FilteredVendorInfo;
  employeeInfo?: IEmployeeInfo;
  tenantInfo?: ITenantInfo;
  roles: IUserRoleType[];
  isConnected: boolean;
  phoneNumber?: string;
  userType?: UserType;
  displayName: string;
  firstName?: string;
  fullName?: string;
  lastName?: string;
  avatar?: string;
}

export interface FilteredUserVendorInfo
  extends Pick<IVendorDetailInfo, 'companyName' | 'businessType'> {
  averageResponseTime?: string;
  averageServiceCost?: number;
  isLinkedAccount?: boolean;
  isPrimaryVendor?: boolean;
  linkedVendorUid?: string;
  completedJobs?: number;
  contactPerson?: string;
  reviewCount?: number;
  serviceType?: string;
  rating?: number;
  vuid?: string;
}

export interface FilteredUserTableData extends Pick<IUser, 'email'> {
  employeeInfo?: FilteredUserEmployeeInfo;
  tenantInfo?: FilteredUserTenantInfo;
  vendorInfo?: FilteredUserVendorInfo;
  phoneNumber?: string;
  isConnected: boolean;
  displayName: string;
  fullName?: string;
  isActive: boolean;
  uid: string;
}

export type ISignupData = {
  companyProfile?: ICompanyProfile;
  accountType: ISignupAccountType;
  termsAccepted: boolean;
  phoneNumber: string;
  displayName: string;
  firstName: string;
  lastName: string;
  location: string;
  password: string;
  timeZone?: string;
  email: string;
  lang: string;
};

export interface IIdentificationType {
  identityVerification?: {
    sessionId?: string;
    sessionStatus?: 'requires_input' | 'stripe_verified';
    documentType?: string;
    issuingCountry?: string;
  };
  processingConsentDate?: Date | string;
  dataProcessingConsent: boolean;
}

export interface FilteredUserTenantInfo {
  propertyAddress?: string; // Full address of the property
  leaseStatus?: string; // active, pending_signature, no_active_lease, etc.
  rentAmount?: number; // Monthly rent amount
  rentStatus?: string; // paid, overdue, pending, etc.
}

export interface IVendorTeamMember
  extends Pick<
    IBaseUserProfile,
    'displayName' | 'phoneNumber' | 'firstName' | 'isActive' | 'lastName' | 'email' | 'uid'
  > {
  lastLogin: Date | null;
  isTeamMember: boolean;
  joinedDate: Date;
  role: string;
}

export interface IBaseUserProfile {
  phoneNumber: string;
  displayName: string;
  firstName: string;
  isActive: boolean;
  lastName: string;
  fullName: string;
  roles: string[];
  avatar: string;
  email: string;
  uid: string;
  id: string;
}

export interface IPasskeyCredential {
  lastUsedAt: Date | null;
  transports?: string[];
  credentialId: string;
  friendlyName: string;
  deviceType: string;
  publicKey: string;
  backedUp: boolean;
  counter: number;
  createdAt: Date;
}

export interface ISignupAccountType extends IAccountType {
  billingInterval: 'monthly' | 'annual';
  totalMonthlyPrice?: number;
  lookUpKey?: string;
  planName: string;
  planId: string;
}

export interface IUserProperty {
  propertyId: string;
  occupancy: string;
  location: string;
  since: string;
  units: number;
  name: string;
  pid: string;
}

export interface IUserFilterOptions {
  role?: IUserRoleType | IUserRoleType[];
  status?: 'active' | 'inactive';
  department?: string;
  search?: string;
}

export interface IExtendedPagination {
  totalPages: number;
  hasNext: boolean;
  hasPrev: boolean;
  total: number;
  limit: number;
  page: number;
}

export interface IUserStats {
  departmentDistribution: StatsDistribution[];
  roleDistribution: StatsDistribution[];
  totalFilteredUsers: number;
}

export interface IBasePagination {
  hasMoreResource: boolean;
  currentPage: number;
  totalPages: number;
  perPage: number;
  total: number;
}

export interface FilteredVendorInfo extends IVendorInfo {
  isPrimaryVendor?: boolean;
  isLinkedAccount: boolean;
  linkedVendorUid?: string;
}

export interface ILinkedVendorUser
  extends Pick<IBaseUserProfile, 'displayName' | 'isActive' | 'email' | 'uid'> {
  phoneNumber?: string;
}

export interface FilteredUserEmployeeInfo {
  startDate?: Date | string;
  department?: string;
  jobTitle?: string;
}

export interface IVendorTeamMembersResponse {
  pagination: IBasePagination;
  items: IVendorTeamMember[];
}

export interface IAccountType {
  category: 'business' | 'individual';
  isEnterpriseAccount: boolean;
}

export interface IContactInfoType {
  contactPerson: string;
  phoneNumber?: string;
  email: string;
}

export interface IRefreshTokenDocument extends Document {
  user: Types.ObjectId;
  token: string;
}

export interface IBaseContactInfo {
  phoneNumber: string;
  email: string;
  name: string;
}

export interface StatsDistribution {
  percentage: number;
  value: number;
  name: string;
}

export interface IPaginatedResult<T> {
  pagination: IExtendedPagination;
  items: T;
}

export type BackgroundCheckStatus = 'pending' | 'approved' | 'failed' | 'not_required';

export type IUserPopulatedDocument = {
  profile: IProfileDocument;
} & IUserDocument;

export interface IUserConsent {
  acceptedOn: Date | null;
  acceptedBy: string;
}

export type LeaseStatusType = 'active' | 'expired' | 'pending' | 'terminated';

export interface IBaseStats {
  onTimeRate: string;
  rating: string;
}

export type RentStatus = 'current' | 'late' | 'overdue' | 'no_lease';

export interface ITenantDetailInfo extends ITenantInfo {}

export type UserType = 'employee' | 'vendor' | 'tenant';

export type IRefreshToken = IRefreshTokenDocument;

export type UserStatus = 'Active' | 'Inactive';

export type ThemePreference = 'light' | 'dark';
