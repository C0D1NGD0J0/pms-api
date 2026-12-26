/**
 * E2E seed — the account the pms-ui Playwright suite logs in as.
 *
 * The UI specs hard-code these ids (pms-ui e2e/qa/helpers.ts), so they must match exactly.
 * Run against an empty or throwaway database only: it deletes and recreates every record it owns.
 *
 *   DEV_DB_URL=mongodb://localhost:27017/pms-e2e npm run seed:e2e
 *
 * Env: DEV_DB_URL (or DATABASE_URL), E2E_USER_EMAIL, E2E_USER_PASSWORD.
 */
import 'dotenv/config';
import mongoose, { Types } from 'mongoose';
import UserModel from '@models/user/user.model';
import LeaseModel from '@models/lease/lease.model';
import ClientModel from '@models/client/client.model';
import VendorModel from '@models/vendor/vendor.model';
import ProfileModel from '@models/profile/profile.model';
import { CURRENCIES } from '@interfaces/utils.interface';
import ExpenseModel from '@models/expense/expense.model';
import InvoiceModel from '@models/invoice/invoice.model';
import PaymentModel from '@models/payments/payments.model';
import PropertyModel from '@models/property/property.model';
import { IUserRole } from '@shared/constants/roles.constants';
import { OwnershipType } from '@interfaces/property.interface';
import GuestPassModel from '@models/guestPass/guestpass.model';
import InspectionModel from '@models/inspection/inspection.model';
import { EmployeeDepartment } from '@interfaces/profile.interface';
import { LeaseStatus, LeaseType } from '@interfaces/lease.interface';
import SubscriptionModel from '@models/subscription/subscription.model';
import NotificationModel from '@models/notification/notification.model';
import PropertyUnitModel from '@models/property-unit/propertyUnit.model';
import ReportModel, { ReportSchedule } from '@models/report/report.model';
import FacilityLedgerEntryModel from '@models/facility/facilityLedgerEntry.model';
import MaintenanceRequestModel from '@models/maintenanceRequest/maintenanceRequest.model';
import { IPaymentGatewayProvider, ISubscriptionStatus } from '@interfaces/subscription.interface';
import {
  PaymentRecordStatus,
  PaymentRecordType,
  PaymentMethod,
} from '@interfaces/payments.interface';
import {
  MaintenanceRequestPriority,
  MaintenanceRequestStatus,
  MaintenanceCategory,
  AvailabilityWindow,
} from '@interfaces/maintenanceRequest.interface';

const MONGO_URI = process.env.DEV_DB_URL || process.env.DATABASE_URL;
const ADMIN_EMAIL = (process.env.E2E_USER_EMAIL || 'wayne@example.com').toLowerCase();
const ADMIN_PASSWORD = process.env.E2E_USER_PASSWORD || 'Password';

const E2E_IDS = {
  cuid: 'MMQHHVX09JJT',
  adminUid: 'IRAOW2Z2E6WP',
  // Long on purpose: copied from a real staff record, and pms-ui's helpers.ts and regression
  // baseline hard-code this exact value. The uid field accepts any string.
  staffUid: '9c2ee2e401a07a163cc24a19361eb4cd382dcaf826cb90c7f233c6f2f5e1ab0e',
  vendorVuid: 'GNTM8EMXMA2Z',
  vendorUid: 'E2EVENDOR001',
  tenantUid: 'E2ETENANT001',
  // No lease, so the create-lease flow can pick them (available-tenants skips leased tenants)
  newTenantUid: 'E2ETENANT002',
};
const CLIENT_NAME = 'Wayne Rooney';
const LOCATION = 'Toronto, ON, Canada';
const SEED_EMAILS = [
  ADMIN_EMAIL,
  'e2e.staff@example.com',
  'e2e.vendor@example.com',
  'e2e.tenant@example.com',
  'e2e.tenant2@example.com',
];

const log = (msg: string) => console.log(msg);

async function seed() {
  await removeExistingSeed();

  const admin = await createUser(E2E_IDS.adminUid, ADMIN_EMAIL, IUserRole.SUPER_ADMIN);
  await ProfileModel.create(profileBase(admin._id, 'E2EPROFADMIN', 'Wayne', 'Rooney'));

  const client = await ClientModel.create({
    cuid: E2E_IDS.cuid,
    accountAdmin: admin._id,
    displayName: CLIENT_NAME,
    accountType: { category: 'individual', isEnterpriseAccount: false },
    dataProcessingConsent: true,
    isVerified: true,
    settings: { defaultCurrency: CURRENCIES.CAD, lang: 'en', timeZone: 'America/Toronto' },
  });

  const now = new Date();
  const subscription = await SubscriptionModel.create({
    cuid: E2E_IDS.cuid,
    client: client._id,
    planName: 'portfolio',
    status: ISubscriptionStatus.ACTIVE,
    startDate: now,
    endDate: new Date(now.getFullYear() + 1, now.getMonth(), now.getDate()),
    billingInterval: 'annual',
    entitlements: {
      eSignature: true,
      maintenanceRequestService: true,
      guestPassService: true,
      reportingAnalytics: true,
      leaseTemplates: true,
      vendorManagement: true,
      smsService: false,
      aiTriage: false,
      aiInvoiceScanning: false,
    },
    billing: {
      provider: IPaymentGatewayProvider.STRIPE,
      planId: 'price_e2e_portfolio',
      customerId: 'cus_e2e',
      subscriberId: 'sub_e2e',
    },
    totalMonthlyPrice: 0,
  });
  await ClientModel.updateOne({ _id: client._id }, { $set: { subscription: subscription._id } });
  log(`  ✓ client ${E2E_IDS.cuid} with super-admin ${ADMIN_EMAIL}`);

  const staff = await createUser(E2E_IDS.staffUid, 'e2e.staff@example.com', IUserRole.STAFF);
  await ProfileModel.create({
    ...profileBase(staff._id, 'E2EPROFSTAFF', 'Rachel', 'Kim'),
    // Operations staff edit the properties they're assigned to; their edits wait for approval
    employeeInfo: {
      department: EmployeeDepartment.OPERATIONS,
      jobTitle: 'Property Manager',
      reportsTo: admin._id,
      startDate: new Date('2025-01-15'),
      permissions: [],
    },
  });
  log(`  ✓ staff ${E2E_IDS.staffUid.slice(0, 12)}…`);

  const vendorUser = await createUser(
    E2E_IDS.vendorUid,
    'e2e.vendor@example.com',
    IUserRole.VENDOR
  );
  const vendor = await VendorModel.create({
    vuid: E2E_IDS.vendorVuid,
    companyName: 'Sparks Electrical Services',
    businessType: 'electrical',
    registrationNumber: 'E2E-VENDOR-001',
    servicesOffered: { electrical: true },
    contactPerson: { name: 'Mike Sparks', email: 'e2e.vendor@example.com', phone: '4165554001' },
    connectedClients: [
      { cuid: E2E_IDS.cuid, isConnected: true, primaryAccountHolderUserId: vendorUser._id },
    ],
  });
  await ProfileModel.create({
    ...profileBase(vendorUser._id, 'E2EPROFVEND1', 'Mike', 'Sparks'),
    vendorInfo: { vendorId: vendor._id, isLinkedAccount: false },
  });
  log(`  ✓ vendor ${E2E_IDS.vendorVuid}`);

  const tenant = await createUser(E2E_IDS.tenantUid, 'e2e.tenant@example.com', IUserRole.TENANT);
  const tenantProfile = await ProfileModel.create({
    ...profileBase(tenant._id, 'E2EPROFTENT1', 'Liam', 'Chen'),
    tenantInfo: {
      employerInfo: [
        {
          cuid: E2E_IDS.cuid,
          companyName: 'Northwind Ltd',
          position: 'Analyst',
          monthlyIncome: 650000,
          contactPerson: 'Jane Doe',
          companyAddress: '1 King St W, Toronto',
          contactEmail: 'hr@northwind.example.com',
        },
      ],
      pets: [{ type: 'cat', breed: 'Tabby', isServiceAnimal: false }],
      emergencyContact: {
        name: 'Mei Chen',
        phone: '4165550199',
        relationship: 'Sister',
        email: 'mei@example.com',
      },
    },
  });
  const newTenant = await createUser(
    E2E_IDS.newTenantUid,
    'e2e.tenant2@example.com',
    IUserRole.TENANT
  );
  await ProfileModel.create(profileBase(newTenant._id, 'E2EPROFTENT2', 'Ava', 'Patel'));
  log('  ✓ tenants e2e.tenant@example.com, e2e.tenant2@example.com');

  const property = await PropertyModel.create({
    cuid: E2E_IDS.cuid,
    name: 'Maple Court',
    propertyType: 'apartment',
    managedBy: admin._id,
    createdBy: admin._id,
    address: {
      streetNumber: '120',
      street: 'Bloor Street West',
      city: 'Toronto',
      state: 'ON',
      country: 'Canada',
      postCode: 'M5S 1T8',
      fullAddress: '120 Bloor Street West, Toronto, ON M5S 1T8, Canada',
    },
    computedLocation: { type: 'Point', coordinates: [-79.3957, 43.6694] },
    description: { text: 'Maple Court — E2E test property.' },
    specifications: { totalArea: 1500, bedrooms: 2, bathrooms: 1, floors: 3 },
    fees: { currency: CURRENCIES.CAD, rentAmount: 0 },
    // Company-owned and verified, so it can be leased (getPropertyLeasingBlock)
    assignedStaff: [staff._id],
    owner: { type: OwnershipType.COMPANY_OWNED },
    verificationStatus: 'verified',
    approvalStatus: 'approved',
    operationalStatus: 'available',
    occupancyStatus: 'partially_occupied',
    maxAllowedUnits: 3,
  });
  const unit = await PropertyUnitModel.create({
    cuid: E2E_IDS.cuid,
    propertyId: property._id,
    unitNumber: '101',
    unitType: 'residential',
    floor: 1,
    status: 'available',
    fees: { currency: CURRENCIES.CAD, rentAmount: 210000, securityDeposit: 105000 },
    specifications: { totalArea: 750, bedrooms: 2, bathrooms: 1 },
    createdBy: admin._id,
    managedBy: admin._id,
  });
  // Free unit for the create-lease flow; the third slot is left for the add-unit flow
  await PropertyUnitModel.create({
    cuid: E2E_IDS.cuid,
    propertyId: property._id,
    unitNumber: '102',
    unitType: 'residential',
    floor: 1,
    status: 'available',
    fees: { currency: CURRENCIES.CAD, rentAmount: 195000, securityDeposit: 97500 },
    specifications: { totalArea: 700, bedrooms: 1, bathrooms: 1 },
    createdBy: admin._id,
    managedBy: admin._id,
  });
  log(`  ✓ property ${property.pid} with units 101 and 102`);

  // Active bank-transfer lease: offline, so the tenant can send proof of payment.
  // Activation is seeded as a manual signature to skip e-signing.
  // Drafted, then signed 10 days before the start, then activated: the order the activity feed
  // shows for a lease made in the app
  const leaseStart = new Date(now.getFullYear(), now.getMonth() - 1, 1);
  const signedOn = new Date(leaseStart.getTime() - 10 * 864e5);
  const draftedOn = new Date(signedOn.getTime() - 2 * 864e5);
  const lease = await LeaseModel.create({
    cuid: E2E_IDS.cuid,
    tenantId: tenant._id,
    status: LeaseStatus.ACTIVE,
    approvalStatus: 'approved',
    type: LeaseType.FIXED_TERM,
    templateType: 'residential-apartment',
    signingMethod: 'manual',
    signedDate: signedOn,
    property: {
      id: property._id,
      unitId: unit._id,
      address: property.address.fullAddress,
      managedBy: admin._id,
    },
    duration: {
      startDate: leaseStart,
      endDate: new Date(now.getFullYear() + 1, now.getMonth() - 1, 0),
      moveInDate: leaseStart,
    },
    fees: {
      rentAmount: 210000,
      securityDeposit: 105000,
      rentDueDay: 1,
      currency: CURRENCIES.CAD,
      acceptedPaymentMethod: 'bank-transfer',
      paymentInstructions: 'E-transfer to rent@example.com',
    },
    petPolicy: { allowed: false },
    renewalOptions: { autoRenew: false },
    leaseDocuments: [
      {
        documentType: 'signed_lease',
        url: 'https://example.com/e2e/lease.pdf',
        key: 'e2e/lease.pdf',
        filename: 'lease.pdf',
        uploadedBy: admin._id,
      },
    ],
    signatures: [
      {
        userId: tenant._id,
        role: IUserRole.TENANT,
        signatureMethod: 'manual',
        signedAt: signedOn,
        signerInfo: { name: 'Liam Chen', email: 'e2e.tenant@example.com' },
      },
    ],
    createdBy: admin._id,
    // Mongoose keeps a createdAt it's given
    createdAt: draftedOn,
    activatedAt: new Date(signedOn.getTime() + 36e5),
    activatedBy: admin._id,
  });
  await PropertyUnitModel.updateOne(
    { _id: unit._id },
    { $set: { status: 'occupied', currentLease: lease._id } }
  );
  await ProfileModel.updateOne(
    { _id: tenantProfile._id },
    {
      $set: {
        'tenantInfo.activeLeases': [
          { cuid: E2E_IDS.cuid, leaseId: lease._id, confirmed: true, confirmedDate: now },
        ],
      },
    }
  );
  log(`  ✓ active lease ${lease.luid}`);

  // Payment.tenant is the tenant's Profile _id. Next month's rent is open (pending, so the
  // tenant can send proof); last month's is paid so "Collected" is not zero.
  const nextDue = new Date(now.getFullYear(), now.getMonth() + 1, 1);
  const lastDue = new Date(now.getFullYear(), now.getMonth() - 1, 1);
  const rentCharge = {
    cuid: E2E_IDS.cuid,
    paymentType: PaymentRecordType.RENT,
    paymentMethod: PaymentMethod.BANK_TRANSFER,
    tenant: tenantProfile._id,
    lease: lease._id,
    propertyId: property._id,
    unitId: unit._id,
    baseAmount: 210000,
    processingFee: 0,
    currency: CURRENCIES.CAD,
    description: 'Rent',
    paymentSource: 'cron' as const,
    lineItems: [{ description: 'Rent', amountInCents: 210000 }],
  };
  await PaymentModel.create({
    ...rentCharge,
    status: PaymentRecordStatus.PENDING,
    dueDate: nextDue,
    period: { month: nextDue.getMonth() + 1, year: nextDue.getFullYear() },
  });
  await PaymentModel.create({
    ...rentCharge,
    status: PaymentRecordStatus.PAID,
    paidAt: lastDue,
    dueDate: lastDue,
    period: { month: lastDue.getMonth() + 1, year: lastDue.getFullYear() },
  });
  // This month's rent already has the tenant's proof attached and waits for the landlord.
  // The approve flow uses it: sending proof uploads to S3, which CI cannot reach.
  const thisDue = new Date(now.getFullYear(), now.getMonth(), 1);
  await PaymentModel.create({
    ...rentCharge,
    status: PaymentRecordStatus.PENDING,
    dueDate: thisDue,
    period: { month: thisDue.getMonth() + 1, year: thisDue.getFullYear() },
    managerReviewRequired: true,
    tenantProof: {
      paidAt: thisDue,
      bankName: 'RBC',
      senderName: 'Liam Chen',
      reference: 'E2E-PROOF-001',
      submittedAt: now,
    },
    receipt: {
      url: 'https://example.com/e2e/receipt.pdf',
      key: 'e2e/receipt.pdf',
      filename: 'receipt.pdf',
      uploadedAt: now,
      uploadedBy: tenant._id,
    },
  });
  log('  ✓ rent charges (1 open, 1 awaiting review, 1 paid)');

  await MaintenanceRequestModel.create({
    cuid: E2E_IDS.cuid,
    propertyId: property._id,
    propertyUnitId: unit._id,
    tenantId: tenant._id,
    createdBy: tenant._id,
    managedBy: admin._id,
    title: 'Kitchen sink leaking',
    description: { text: 'Water pooling under the kitchen sink since Monday.' },
    category: MaintenanceCategory.PLUMBING,
    priority: MaintenanceRequestPriority.MEDIUM,
    status: MaintenanceRequestStatus.OPEN,
    permissionToEnter: true,
    availabilityInfo: { options: [AvailabilityWindow.WEEKDAYS_ONLY, AvailabilityWindow.MORNING] },
  });
  log('  ✓ service request');
}

async function removeExistingSeed() {
  const users = await UserModel.find({ email: { $in: SEED_EMAILS } }).select('_id');
  const userIds = users.map((user) => user._id);

  await Promise.all([
    ProfileModel.deleteMany({ user: { $in: userIds } }),
    UserModel.deleteMany({ _id: { $in: userIds } }),
    ClientModel.deleteMany({ cuid: E2E_IDS.cuid }),
    SubscriptionModel.deleteMany({ cuid: E2E_IDS.cuid }),
    PropertyModel.deleteMany({ cuid: E2E_IDS.cuid }),
    PropertyUnitModel.deleteMany({ cuid: E2E_IDS.cuid }),
    LeaseModel.deleteMany({ cuid: E2E_IDS.cuid }),
    PaymentModel.deleteMany({ cuid: E2E_IDS.cuid }),
    MaintenanceRequestModel.deleteMany({ cuid: E2E_IDS.cuid }),
    VendorModel.deleteMany({ vuid: E2E_IDS.vendorVuid }),
    // Everything else scoped to the client, so a recreated client starts clean instead of
    // inheriting notifications and records about properties that no longer exist
    NotificationModel.deleteMany({ cuid: E2E_IDS.cuid }),
    InspectionModel.deleteMany({ cuid: E2E_IDS.cuid }),
    InvoiceModel.deleteMany({ cuid: E2E_IDS.cuid }),
    ExpenseModel.deleteMany({ cuid: E2E_IDS.cuid }),
    GuestPassModel.deleteMany({ cuid: E2E_IDS.cuid }),
    FacilityLedgerEntryModel.deleteMany({ cuid: E2E_IDS.cuid }),
    ReportModel.deleteMany({ cuid: E2E_IDS.cuid }),
    ReportSchedule.deleteMany({ cuid: E2E_IDS.cuid }),
  ]);
}

async function main() {
  if (process.env.NODE_ENV === 'production') {
    throw new Error('Refusing to run the E2E seed with NODE_ENV=production');
  }
  if (!MONGO_URI) {
    throw new Error('Set DEV_DB_URL (or DATABASE_URL) to the E2E database');
  }
  // The seed deletes and recreates client MMQHHVX09JJT, which is also the dev account,
  // and dotenv would otherwise point it at the dev database from .env
  const databaseName = new URL(MONGO_URI).pathname.replace('/', '');
  if (!databaseName.includes('e2e')) {
    throw new Error(
      `Refusing to seed "${databaseName}": use a database whose name contains "e2e", e.g. mongodb://localhost:27017/pms_e2e`
    );
  }

  mongoose.set('autoIndex', false);
  await mongoose.connect(MONGO_URI);
  log('Seeding E2E data…');
  await seed();
  await mongoose.disconnect();
  log('E2E seed complete.');
}

function profileBase(userId: Types.ObjectId, puid: string, firstName: string, lastName: string) {
  const now = new Date();
  return {
    user: userId,
    puid,
    personalInfo: personalInfo(firstName, lastName),
    settings: { lang: 'en', timeZone: 'America/Toronto' },
    policies: {
      tos: { accepted: true, acceptedOn: now },
      privacy: { accepted: true, acceptedOn: now },
    },
  };
}

// UserModel.create runs the pre-save hook, which hashes the plain password once
async function createUser(
  uid: string,
  email: string,
  role: IUserRole,
  extra: Record<string, unknown> = {}
) {
  return UserModel.create({
    uid,
    email,
    password: ADMIN_PASSWORD,
    isActive: true,
    activationToken: '',
    activecuid: E2E_IDS.cuid,
    cuids: [clientConnection(role, extra)],
    consent: { acceptedOn: new Date(), acceptedBy: 'e2e-seed' },
  });
}

function clientConnection(role: IUserRole, extra: Record<string, unknown> = {}) {
  return {
    cuid: E2E_IDS.cuid,
    roles: [role],
    primaryRole: role,
    clientDisplayName: CLIENT_NAME,
    isConnected: true,
    requiresOnboarding: false,
    ...extra,
  };
}

function personalInfo(firstName: string, lastName: string) {
  return {
    firstName,
    lastName,
    displayName: `${firstName} ${lastName}`,
    location: LOCATION,
    phoneNumber: '',
  };
}

main().catch(async (error) => {
  console.error('E2E seed failed:', error.message ?? error);
  await mongoose.disconnect();
  process.exit(1);
});
