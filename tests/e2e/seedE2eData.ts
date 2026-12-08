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
import ClientModel from '@models/client/client.model';
import VendorModel from '@models/vendor/vendor.model';
import ProfileModel from '@models/profile/profile.model';
import PropertyModel from '@models/property/property.model';
import SubscriptionModel from '@models/subscription/subscription.model';
import PropertyUnitModel from '@models/property-unit/propertyUnit.model';

const MONGO_URI = process.env.DEV_DB_URL || process.env.DATABASE_URL;
const ADMIN_EMAIL = (process.env.E2E_USER_EMAIL || 'wayne@example.com').toLowerCase();
const ADMIN_PASSWORD = process.env.E2E_USER_PASSWORD || 'Password';

const E2E_IDS = {
  cuid: 'MMQHHVX09JJT',
  adminUid: 'IRAOW2Z2E6WP',
  staffUid: '9c2ee2e401a07a163cc24a19361eb4cd382dcaf826cb90c7f233c6f2f5e1ab0e',
  vendorVuid: 'GNTM8EMXMA2Z',
  vendorUid: 'E2EVENDOR001',
  tenantUid: 'E2ETENANT001',
};
const CLIENT_NAME = 'Wayne Rooney';
const LOCATION = 'Toronto, ON, Canada';
const SEED_EMAILS = [
  ADMIN_EMAIL,
  'e2e.staff@example.com',
  'e2e.vendor@example.com',
  'e2e.tenant@example.com',
];

const log = (msg: string) => console.log(msg);

async function seed() {
  await removeExistingSeed();

  const admin = await createUser(E2E_IDS.adminUid, ADMIN_EMAIL, 'super-admin');
  await ProfileModel.create(profileBase(admin._id, 'E2EPROFADMIN', 'Wayne', 'Rooney'));

  const client = await ClientModel.create({
    cuid: E2E_IDS.cuid,
    accountAdmin: admin._id,
    displayName: CLIENT_NAME,
    accountType: { category: 'individual', isEnterpriseAccount: false },
    dataProcessingConsent: true,
    isVerified: true,
    settings: { defaultCurrency: 'CAD', lang: 'en', timeZone: 'America/Toronto' },
  });

  const now = new Date();
  const subscription = await SubscriptionModel.create({
    cuid: E2E_IDS.cuid,
    client: client._id,
    planName: 'portfolio',
    status: 'active',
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
      provider: 'stripe',
      planId: 'price_e2e_portfolio',
      customerId: 'cus_e2e',
      subscriberId: 'sub_e2e',
    },
    totalMonthlyPrice: 0,
  });
  await ClientModel.updateOne({ _id: client._id }, { $set: { subscription: subscription._id } });
  log(`  ✓ client ${E2E_IDS.cuid} with super-admin ${ADMIN_EMAIL}`);

  const staff = await createUser(E2E_IDS.staffUid, 'e2e.staff@example.com', 'staff');
  await ProfileModel.create({
    ...profileBase(staff._id, 'E2EPROFSTAFF', 'Rachel', 'Kim'),
    employeeInfo: {
      department: 'operations',
      jobTitle: 'Property Manager',
      reportsTo: admin._id,
      startDate: new Date('2025-01-15'),
      permissions: [],
    },
  });
  log(`  ✓ staff ${E2E_IDS.staffUid.slice(0, 12)}…`);

  const vendorUser = await createUser(E2E_IDS.vendorUid, 'e2e.vendor@example.com', 'vendor');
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

  const tenant = await createUser(E2E_IDS.tenantUid, 'e2e.tenant@example.com', 'tenant');
  await ProfileModel.create(profileBase(tenant._id, 'E2EPROFTENT1', 'Liam', 'Chen'));
  log('  ✓ tenant e2e.tenant@example.com');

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
    fees: { currency: 'CAD', rentAmount: 0 },
    approvalStatus: 'approved',
    operationalStatus: 'available',
    occupancyStatus: 'vacant',
    maxAllowedUnits: 2,
  });
  await PropertyUnitModel.create({
    cuid: E2E_IDS.cuid,
    propertyId: property._id,
    unitNumber: '101',
    unitType: 'residential',
    floor: 1,
    status: 'available',
    fees: { currency: 'CAD', rentAmount: 210000, securityDeposit: 105000 },
    specifications: { totalArea: 750, bedrooms: 2, bathrooms: 1 },
    createdBy: admin._id,
    managedBy: admin._id,
  });
  log(`  ✓ property ${property.pid} with unit 101`);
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
    VendorModel.deleteMany({ vuid: E2E_IDS.vendorVuid }),
  ]);
}

async function main() {
  if (process.env.NODE_ENV === 'production') {
    throw new Error('Refusing to run the E2E seed with NODE_ENV=production');
  }
  if (!MONGO_URI) {
    throw new Error('Set DEV_DB_URL (or DATABASE_URL) to the E2E database');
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
  role: string,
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

function personalInfo(firstName: string, lastName: string) {
  return {
    firstName,
    lastName,
    displayName: `${firstName} ${lastName}`,
    location: LOCATION,
    phoneNumber: '',
  };
}

function clientConnection(role: string, extra: Record<string, unknown> = {}) {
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

main().catch(async (error) => {
  console.error('E2E seed failed:', error.message ?? error);
  await mongoose.disconnect();
  process.exit(1);
});
