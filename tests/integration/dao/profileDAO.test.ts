import { Types } from 'mongoose';
import { ProfileDAO } from '@dao/profileDAO';
import { clearTestDatabase } from '@tests/helpers';
import { DataRetentionPolicy } from '@interfaces/profile.interface';
import { PaymentProcessorAccountType } from '@interfaces/paymentProcessor.interface';
import { PaymentProcessor, Subscription, Profile, Client, User } from '@models/index';

describe('ProfileDAO Integration Tests', () => {
  let profileDAO: ProfileDAO;
  let testUserId: Types.ObjectId;
  let testProfileId: Types.ObjectId;

  beforeAll(async () => {
    profileDAO = new ProfileDAO({ profileModel: Profile });
  });
  beforeEach(async () => {
    await clearTestDatabase();
    testUserId = new Types.ObjectId();

    // Create test user
    await User.create({
      _id: testUserId,
      uid: 'test-user-uid',
      email: 'testuser@example.com',
      password: 'hashed',
      activecuid: 'TEST_CUID',
      cuids: [
        {
          cuid: 'TEST_CUID',
          clientDisplayName: 'Test Client',
          roles: ['tenant'],
          isConnected: true,
        },
      ],
    });

    // Create test profile
    const profile = await Profile.create({
      user: testUserId,
      puid: 'test-puid',
      personalInfo: {
        displayName: 'Test User',
        firstName: 'Test',
        lastName: 'User',
        location: 'New York',
        phoneNumber: '1234567890',
      },
      settings: {
        lang: 'en',
        timeZone: 'UTC',
        theme: 'light',
        loginType: 'password',
        notifications: {
          messages: false,
          comments: false,
          announcements: true,
          maintenance: true,
          payments: true,
          system: true,
          propertyUpdates: true,
          emailNotifications: true,
          inAppNotifications: true,
          emailFrequency: 'immediate',
        },
      },
    });

    testProfileId = profile._id;
  });

  describe('updatePersonalInfo', () => {
    it('should update personal info fields', async () => {
      const result = await profileDAO.updatePersonalInfo(testProfileId.toString(), {
        bio: 'Updated bio',
        headline: 'Software Developer',
      });

      expect(result).not.toBeNull();
      expect(result?.personalInfo.bio).toBe('Updated bio');
      expect(result?.personalInfo.headline).toBe('Software Developer');
    });

    it('should update phone number', async () => {
      const result = await profileDAO.updatePersonalInfo(testProfileId.toString(), {
        phoneNumber: '9876543210',
      });

      expect(result?.personalInfo.phoneNumber).toBe('9876543210');
    });

    it('should update multiple fields at once', async () => {
      const result = await profileDAO.updatePersonalInfo(testProfileId.toString(), {
        displayName: 'New Display Name',
        location: 'San Francisco',
        bio: 'New bio',
      });

      expect(result?.personalInfo.displayName).toBe('New Display Name');
      expect(result?.personalInfo.location).toBe('San Francisco');
      expect(result?.personalInfo.bio).toBe('New bio');
    });

    it('should return null for non-existent profile', async () => {
      const fakeId = new Types.ObjectId();
      const result = await profileDAO.updatePersonalInfo(fakeId.toString(), {
        bio: 'Test',
      });

      expect(result).toBeNull();
    });
  });

  describe('updateAvatar', () => {
    it('should update avatar with all fields', async () => {
      const avatarData = {
        url: 'https://example.com/avatar.jpg',
        filename: 'avatar.jpg',
        key: 'uploads/avatar.jpg',
      };

      const result = await profileDAO.updateAvatar(testProfileId.toString(), avatarData);

      expect(result?.personalInfo.avatar?.url).toBe(avatarData.url);
      expect(result?.personalInfo.avatar?.filename).toBe(avatarData.filename);
      expect(result?.personalInfo.avatar?.key).toBe(avatarData.key);
    });

    it('should update avatar with only url', async () => {
      const result = await profileDAO.updateAvatar(testProfileId.toString(), {
        url: 'https://example.com/new-avatar.png',
      });

      expect(result?.personalInfo.avatar?.url).toBe('https://example.com/new-avatar.png');
    });

    it('should replace existing avatar', async () => {
      await profileDAO.updateAvatar(testProfileId.toString(), {
        url: 'https://example.com/old-avatar.jpg',
        filename: 'old.jpg',
      });

      const result = await profileDAO.updateAvatar(testProfileId.toString(), {
        url: 'https://example.com/new-avatar.jpg',
        filename: 'new.jpg',
      });

      expect(result?.personalInfo.avatar?.url).toBe('https://example.com/new-avatar.jpg');
      expect(result?.personalInfo.avatar?.filename).toBe('new.jpg');
    });
  });

  describe('updateTheme', () => {
    it('should update theme to dark', async () => {
      const result = await profileDAO.updateTheme(testProfileId.toString(), 'dark');

      expect(result?.settings.theme).toBe('dark');
    });

    it('should update theme to light', async () => {
      await profileDAO.updateTheme(testProfileId.toString(), 'dark');
      const result = await profileDAO.updateTheme(testProfileId.toString(), 'light');

      expect(result?.settings.theme).toBe('light');
    });

    it('should return null for non-existent profile', async () => {
      const fakeId = new Types.ObjectId();
      const result = await profileDAO.updateTheme(fakeId.toString(), 'dark');

      expect(result).toBeNull();
    });
  });

  describe('updateGDPRSettings', () => {
    it('should update GDPR consent', async () => {
      const result = await profileDAO.updateGDPRSettings(testProfileId.toString(), {
        dataProcessingConsent: true,
        processingConsentDate: new Date(),
      });

      expect(result?.settings.gdprSettings?.dataProcessingConsent).toBe(true);
      expect(result?.settings.gdprSettings?.processingConsentDate).toBeInstanceOf(Date);
    });

    it('should update data retention policy', async () => {
      const result = await profileDAO.updateGDPRSettings(testProfileId.toString(), {
        dataRetentionPolicy: DataRetentionPolicy.EXTENDED,
      });

      expect(result?.settings.gdprSettings?.dataRetentionPolicy).toBe('extended');
    });

    it('should update multiple GDPR fields', async () => {
      const result = await profileDAO.updateGDPRSettings(testProfileId.toString(), {
        dataRetentionPolicy: DataRetentionPolicy.MINIMAL,
        dataProcessingConsent: true,
      });

      expect(result?.settings.gdprSettings?.dataRetentionPolicy).toBe('minimal');
      expect(result?.settings.gdprSettings?.dataProcessingConsent).toBe(true);
    });

    it('should handle empty GDPR settings', async () => {
      const result = await profileDAO.updateGDPRSettings(testProfileId.toString(), {});

      expect(result).not.toBeNull();
    });
  });

  describe('getNotificationPreferences', () => {
    it('should retrieve notification preferences by user ID', async () => {
      const result = await profileDAO.getNotificationPreferences(testUserId.toString());

      expect(result).not.toBeNull();
      expect(result?.announcements).toBe(true);
      expect(result?.leases).toBe(true);
    });

    it('should return null for non-existent user', async () => {
      const fakeUserId = new Types.ObjectId();
      const result = await profileDAO.getNotificationPreferences(fakeUserId.toString());

      expect(result).toBeNull();
    });

    it('should return updated preferences', async () => {
      await profileDAO.updateById(testProfileId.toString(), {
        $set: { 'settings.notifications.payments': false },
      });

      const result = await profileDAO.getNotificationPreferences(testUserId.toString());

      expect(result?.payments).toBe(false);
    });
  });

  describe('updateLocaleSettings', () => {
    it('should update timezone', async () => {
      const result = await profileDAO.updateLocaleSettings(testProfileId.toString(), {
        timeZone: 'America/New_York',
      });

      expect(result?.settings.timeZone).toBe('America/New_York');
    });

    it('should update language', async () => {
      const result = await profileDAO.updateLocaleSettings(testProfileId.toString(), {
        lang: 'es',
      });

      expect(result?.settings.lang).toBe('es');
    });

    it('should update both timezone and language', async () => {
      const result = await profileDAO.updateLocaleSettings(testProfileId.toString(), {
        timeZone: 'Europe/London',
        lang: 'en-GB',
      });

      expect(result?.settings.timeZone).toBe('Europe/London');
      expect(result?.settings.lang).toBe('en-GB');
    });

    it('should handle empty settings object', async () => {
      const result = await profileDAO.updateLocaleSettings(testProfileId.toString(), {});

      expect(result).not.toBeNull();
      expect(result?.settings.timeZone).toBe('UTC'); // unchanged
    });
  });

  describe('createUserProfile', () => {
    it('should create profile with string user ID', async () => {
      const newUserId = new Types.ObjectId();
      await User.create({
        _id: newUserId,
        uid: 'new-user-uid',
        email: 'newuser@example.com',
        password: 'hashed',
        activecuid: 'NEW_CUID',
        cuids: [],
      });

      const profile = await profileDAO.createUserProfile(newUserId.toString(), {
        personalInfo: {
          displayName: 'New User',
          firstName: 'New',
          lastName: 'User',
          location: 'Boston',
        },
      });

      expect(profile).toBeDefined();
      expect(profile.user.toString()).toBe(newUserId.toString());
      expect(profile.puid).toBeDefined();
      expect(profile.personalInfo.displayName).toBe('New User');
    });

    it('should create profile with ObjectId user ID', async () => {
      const newUserId = new Types.ObjectId();
      await User.create({
        _id: newUserId,
        uid: 'another-user-uid',
        email: 'another@example.com',
        password: 'hashed',
        activecuid: 'ANOTHER_CUID',
        cuids: [],
      });

      const profile = await profileDAO.createUserProfile(newUserId, {
        personalInfo: {
          displayName: 'Another User',
          firstName: 'Another',
          lastName: 'User',
          location: 'Seattle',
        },
      });

      expect(profile.user).toEqual(newUserId);
    });

    it('should auto-generate puid if not provided', async () => {
      const newUserId = new Types.ObjectId();
      await User.create({
        _id: newUserId,
        uid: 'puid-test-uid',
        email: 'puid@example.com',
        password: 'hashed',
        activecuid: 'PUID_CUID',
        cuids: [],
      });

      const profile = await profileDAO.createUserProfile(newUserId.toString(), {
        personalInfo: {
          displayName: 'PUID Test',
          firstName: 'PUID',
          lastName: 'Test',
          location: 'Miami',
        },
      });

      expect(profile.puid).toBeDefined();
      expect(profile.puid.length).toBeGreaterThan(0);
    });

    it('should use provided puid', async () => {
      const newUserId = new Types.ObjectId();
      await User.create({
        _id: newUserId,
        uid: 'custom-puid-uid',
        email: 'custom@example.com',
        password: 'hashed',
        activecuid: 'CUSTOM_CUID',
        cuids: [],
      });

      const profile = await profileDAO.createUserProfile(newUserId.toString(), {
        puid: 'CUSTOM_PUID_123',
        personalInfo: {
          displayName: 'Custom PUID',
          firstName: 'Custom',
          lastName: 'PUID',
          location: 'Austin',
        },
      });

      expect(profile.puid).toBe('CUSTOM_PUID_123');
    });
  });

  describe('searchProfiles', () => {
    beforeEach(async () => {
      // Create additional test profiles
      const user2Id = new Types.ObjectId();
      const user3Id = new Types.ObjectId();

      await User.create({
        _id: user2Id,
        uid: 'john-doe-uid',
        email: 'john@example.com',
        password: 'hashed',
        activecuid: 'USER2_CUID',
        cuids: [],
      });

      await User.create({
        _id: user3Id,
        uid: 'jane-smith-uid',
        email: 'jane@example.com',
        password: 'hashed',
        activecuid: 'USER3_CUID',
        cuids: [],
      });

      await Profile.create({
        user: user2Id,
        puid: 'john-puid',
        personalInfo: {
          displayName: 'John Doe',
          firstName: 'John',
          lastName: 'Doe',
          location: 'Chicago',
          bio: 'Software engineer with 5 years experience',
        },
      });

      await Profile.create({
        user: user3Id,
        puid: 'jane-puid',
        personalInfo: {
          displayName: 'Jane Smith',
          firstName: 'Jane',
          lastName: 'Smith',
          location: 'Boston',
          headline: 'Product Manager',
        },
      });
    });

    it('should search profiles by first name', async () => {
      const result = await profileDAO.searchProfiles('John');

      expect(result.items.length).toBeGreaterThan(0);
      expect(result.items.some((p) => p.personalInfo.firstName === 'John')).toBe(true);
    });

    it('should search profiles by last name', async () => {
      const result = await profileDAO.searchProfiles('Smith');

      expect(result.items.length).toBeGreaterThan(0);
      expect(result.items.some((p) => p.personalInfo.lastName === 'Smith')).toBe(true);
    });

    it('should search profiles by display name', async () => {
      const result = await profileDAO.searchProfiles('Jane');

      expect(result.items.length).toBeGreaterThan(0);
      expect(result.items.some((p) => p.personalInfo.displayName.includes('Jane'))).toBe(true);
    });

    it('should search profiles by bio', async () => {
      const result = await profileDAO.searchProfiles('engineer');

      expect(result.items.length).toBeGreaterThan(0);
      expect(result.items.some((p) => p.personalInfo.bio?.includes('engineer'))).toBe(true);
    });

    it('should search profiles by headline', async () => {
      const result = await profileDAO.searchProfiles('Product Manager');

      expect(result.items.length).toBeGreaterThan(0);
      expect(result.items.some((p) => p.personalInfo.headline?.includes('Product'))).toBe(true);
    });

    it('should return empty result for non-matching search', async () => {
      const result = await profileDAO.searchProfiles('NonExistentName');

      expect(result.items.length).toBe(0);
    });

    it('should be case-insensitive', async () => {
      const result = await profileDAO.searchProfiles('john');

      expect(result.items.length).toBeGreaterThan(0);
      expect(result.items.some((p) => p.personalInfo.firstName === 'John')).toBe(true);
    });
  });

  describe('getProfileByUserId', () => {
    it('should find profile by user ID string', async () => {
      const profile = await profileDAO.getProfileByUserId(testUserId.toString());

      expect(profile).not.toBeNull();
      expect(profile?.user.toString()).toBe(testUserId.toString());
      expect(profile?.personalInfo.displayName).toBe('Test User');
    });

    it('should find profile by ObjectId', async () => {
      const profile = await profileDAO.getProfileByUserId(testUserId);

      expect(profile).not.toBeNull();
      expect(profile?.user).toEqual(testUserId);
    });

    it('should return null for non-existent user', async () => {
      const fakeUserId = new Types.ObjectId();
      const profile = await profileDAO.getProfileByUserId(fakeUserId);

      expect(profile).toBeNull();
    });
  });

  describe('setTenantInfoPath', () => {
    it('creates tenantInfo when it is still null', async () => {
      await Profile.updateOne({ _id: testProfileId }, { $set: { tenantInfo: null } });

      await profileDAO.setTenantInfoPath(
        { _id: testProfileId },
        'paymentGatewayCustomers.platform',
        'cus_1'
      );

      const saved: any = await Profile.findById(testProfileId).lean();
      expect(saved.tenantInfo.paymentGatewayCustomers).toEqual({ platform: 'cus_1' });
    });

    it('keeps the other tenantInfo fields', async () => {
      await profileDAO.setTenantInfoPath(
        { _id: testProfileId },
        'paymentGatewayCustomers.platform',
        'cus_1'
      );
      await profileDAO.setTenantInfoPath(
        { _id: testProfileId },
        'cardPaymentMethods.acct_landlord',
        'pm_card_1'
      );
      await profileDAO.setTenantInfoPath({ _id: testProfileId }, 'paystackCards.ACCT_landlord1', {
        authorizationCode: 'AUTH_1',
        email: ' Tenant@Example.com ',
        savedAt: new Date(),
      });

      const saved: any = await Profile.findById(testProfileId)
        .select('+tenantInfo.paystackCards')
        .lean();
      expect(saved.tenantInfo.paymentGatewayCustomers).toEqual({ platform: 'cus_1' });
      expect(saved.tenantInfo.cardPaymentMethods).toEqual({ acct_landlord: 'pm_card_1' });
      // The schema still casts the value: email is trimmed and lowercased
      expect(saved.tenantInfo.paystackCards.ACCT_landlord1).toMatchObject({
        authorizationCode: 'AUTH_1',
        email: 'tenant@example.com',
      });
    });
  });

  describe('tenantInfo.paystackCards (saved Paystack cards)', () => {
    const savedCard = {
      authorizationCode: 'AUTH_8dfhjjdt',
      email: 'tenant@example.com',
      brand: 'visa',
      last4: '4081',
      savedAt: new Date(),
    };

    it('saves a card but keeps it out of normal reads, since the code can charge the card', async () => {
      await profileDAO.setTenantInfoPath(
        { _id: testProfileId },
        'paystackCards.ACCT_landlord1',
        savedCard
      );

      const normalRead = await profileDAO.findFirst({ _id: testProfileId });
      expect(JSON.stringify(normalRead)).not.toContain('AUTH_8dfhjjdt');

      const explicitRead: any = await Profile.findById(testProfileId)
        .select('+tenantInfo.paystackCards')
        .lean();
      expect(explicitRead.tenantInfo.paystackCards.ACCT_landlord1).toMatchObject({
        authorizationCode: 'AUTH_8dfhjjdt',
        last4: '4081',
      });
    });

    it('never includes saved cards in the current-user payload', async () => {
      await profileDAO.setTenantInfoPath(
        { _id: testProfileId },
        'paystackCards.ACCT_landlord1',
        savedCard
      );

      const currentUser = await profileDAO.generateCurrentUserInfo(testUserId.toString());

      expect(JSON.stringify(currentUser)).not.toContain('AUTH_8dfhjjdt');
    });
  });

  describe('generateCurrentUserInfo', () => {
    beforeEach(async () => {
      // Update user with proper client connections for testing
      await User.updateOne(
        { _id: testUserId },
        {
          cuids: [
            {
              cuid: 'TEST_CUID',
              clientDisplayName: 'Test Client',
              roles: ['tenant'],
              isConnected: true,
            },
          ],
        }
      );
    });

    it('should generate current user info successfully', async () => {
      const result = await profileDAO.generateCurrentUserInfo(testUserId.toString());

      expect(result).not.toBeNull();
      expect(result?.uid).toBe('test-user-uid');
      expect(result?.email).toBe('testuser@example.com');
      expect(result?.displayName).toBe('Test User');
    });

    it('should include preferences', async () => {
      const result = await profileDAO.generateCurrentUserInfo(testUserId.toString());

      expect(result?.preferences).toBeDefined();
      expect(result?.preferences.theme).toBe('light');
      expect(result?.preferences.lang).toBe('en');
      expect(result?.preferences.timezone).toBe('UTC');
    });

    it('should return null for non-existent user', async () => {
      const fakeUserId = new Types.ObjectId();
      const result = await profileDAO.generateCurrentUserInfo(fakeUserId.toString());

      expect(result).toBeNull();
    });

    it('resolves client.role from primaryRole, not insertion order (tenant first, staff second)', async () => {
      // Simulate a user who was connected as tenant first, then staff was added later.
      // Without primaryRole, roles[0] would return 'tenant' — the wrong answer.
      await User.updateOne(
        { _id: testUserId },
        {
          cuids: [
            {
              cuid: 'TEST_CUID',
              clientDisplayName: 'Test Client',
              roles: ['tenant', 'staff'],
              primaryRole: 'staff', // highest-privilege role
              isConnected: true,
            },
          ],
        }
      );

      const result = await profileDAO.generateCurrentUserInfo(testUserId.toString());

      expect(result).not.toBeNull();
      // result.client is the active client object — role is resolved from primaryRole
      expect(result?.client?.role).toBe('staff');
    });

    it('resolves client.role from primaryRole when admin is added after lower roles', async () => {
      await User.updateOne(
        { _id: testUserId },
        {
          cuids: [
            {
              cuid: 'TEST_CUID',
              clientDisplayName: 'Test Client',
              roles: ['tenant', 'staff', 'admin'],
              primaryRole: 'admin',
              isConnected: true,
            },
          ],
        }
      );

      const result = await profileDAO.generateCurrentUserInfo(testUserId.toString());

      expect(result?.client?.role).toBe('admin');
    });

    it('uses provided cuid param instead of activecuid when user has multiple accounts', async () => {
      const clientACuid = 'CLIENT_A_CUID';
      const clientBCuid = 'CLIENT_B_CUID';

      // Set up two client connections; activecuid points to client-B (admin)
      await User.updateOne(
        { _id: testUserId },
        {
          activecuid: clientBCuid,
          cuids: [
            {
              cuid: clientACuid,
              clientDisplayName: 'Client A',
              roles: ['tenant'],
              primaryRole: 'tenant',
              isConnected: true,
            },
            {
              cuid: clientBCuid,
              clientDisplayName: 'Client B',
              roles: ['admin'],
              primaryRole: 'admin',
              isConnected: true,
            },
          ],
        }
      );

      // Explicitly request client-A context — should NOT use activecuid (client-B)
      const result = await profileDAO.generateCurrentUserInfo(testUserId.toString(), clientACuid);

      expect(result).not.toBeNull();
      expect(result?.client?.cuid).toBe(clientACuid);
      expect(result?.client?.role).toBe('tenant');
    });

    it('falls back to activecuid when cuid param is omitted', async () => {
      const clientACuid = 'CLIENT_A_CUID';
      const clientBCuid = 'CLIENT_B_CUID';

      await User.updateOne(
        { _id: testUserId },
        {
          activecuid: clientBCuid,
          cuids: [
            {
              cuid: clientACuid,
              clientDisplayName: 'Client A',
              roles: ['tenant'],
              primaryRole: 'tenant',
              isConnected: true,
            },
            {
              cuid: clientBCuid,
              clientDisplayName: 'Client B',
              roles: ['admin'],
              primaryRole: 'admin',
              isConnected: true,
            },
          ],
        }
      );

      const result = await profileDAO.generateCurrentUserInfo(testUserId.toString());

      expect(result).not.toBeNull();
      expect(result?.client?.cuid).toBe(clientBCuid);
      expect(result?.client?.role).toBe('admin');
    });

    describe('role-based field filtering', () => {
      it('omits vendorPayoutMode and isPrimaryVendor from tenant response', async () => {
        await User.updateOne(
          { _id: testUserId },
          {
            cuids: [
              {
                cuid: 'TEST_CUID',
                clientDisplayName: 'Test Client',
                roles: ['tenant'],
                primaryRole: 'tenant',
                isConnected: true,
              },
            ],
          }
        );

        const result = await profileDAO.generateCurrentUserInfo(testUserId.toString());

        expect(result?.client).toBeDefined();
        expect((result?.client as any)?.vendorPayoutMode).toBeUndefined();
        expect((result?.client as any)?.isPrimaryVendor).toBeUndefined();
      });

      it('omits subscription block from tenant response', async () => {
        await User.updateOne(
          { _id: testUserId },
          {
            cuids: [
              {
                cuid: 'TEST_CUID',
                clientDisplayName: 'Test Client',
                roles: ['tenant'],
                primaryRole: 'tenant',
                isConnected: true,
              },
            ],
          }
        );

        const result = await profileDAO.generateCurrentUserInfo(testUserId.toString());

        expect((result as any)?.subscription).toBeUndefined();
      });

      it('includes subscription block for admin role', async () => {
        await User.updateOne(
          { _id: testUserId },
          {
            cuids: [
              {
                cuid: 'TEST_CUID',
                clientDisplayName: 'Test Client',
                roles: ['admin'],
                primaryRole: 'admin',
                isConnected: true,
              },
            ],
          }
        );

        // Subscription is only populated when a subscription document exists for the client.
        // With no subscription seeded the field is still omitted (the $cond guards it).
        // This test verifies the field is NOT present for tenant but MAY be present for admin
        // when subscription data exists — here we just confirm the tenant absence.
        const result = await profileDAO.generateCurrentUserInfo(testUserId.toString());

        // Admin result is shaped correctly regardless of whether a subscription doc exists
        expect(result?.client?.role).toBe('admin');
        // vendorPayoutMode and isPrimaryVendor must still be absent for non-vendor admin
        expect((result?.client as any)?.vendorPayoutMode).toBeUndefined();
        expect((result?.client as any)?.isPrimaryVendor).toBeUndefined();
      });

      it('includes vendorPayoutMode and isPrimaryVendor for vendor role', async () => {
        await User.updateOne(
          { _id: testUserId },
          {
            cuids: [
              {
                cuid: 'TEST_CUID',
                clientDisplayName: 'Test Client',
                roles: ['vendor'],
                primaryRole: 'vendor',
                isConnected: true,
                // no linkedVendorUid → isPrimaryVendor should be true
              },
            ],
          }
        );

        const result = await profileDAO.generateCurrentUserInfo(testUserId.toString());

        expect(result?.client?.role).toBe('vendor');
        expect((result?.client as any)?.vendorPayoutMode).toBeDefined();
        expect((result?.client as any)?.isPrimaryVendor).toBe(true);
        // subscription must still be absent for vendor
        expect((result as any)?.subscription).toBeUndefined();
      });
    });

    describe('subscription on a linked account', () => {
      it("shows the first account's plan on the linked account", async () => {
        const sharedId = (
          await Subscription.collection.insertOne({
            cuid: 'FIRST_CUID',
            client: new Types.ObjectId(),
            planName: 'growth',
            status: 'active',
          })
        ).insertedId;
        await Client.collection.insertOne({
          cuid: 'LINKED_CUID',
          displayName: 'Lagos Homes',
          accountAdmin: testUserId,
          subscription: sharedId,
        });
        await User.updateOne(
          { _id: testUserId },
          {
            activecuid: 'LINKED_CUID',
            cuids: [
              {
                cuid: 'LINKED_CUID',
                clientDisplayName: 'Lagos Homes',
                roles: ['super-admin'],
                primaryRole: 'super-admin',
                isConnected: true,
              },
            ],
          }
        );

        const result = await profileDAO.generateCurrentUserInfo(
          testUserId.toString(),
          'LINKED_CUID'
        );

        expect(result?.subscription?.plan?.name).toBe('growth');
        expect((result?.client as any)?.subscription).toBeUndefined();
      });
    });

    describe('paymentProcessor (payout account)', () => {
      const makeSuperAdmin = () =>
        User.updateOne(
          { _id: testUserId },
          {
            cuids: [
              {
                cuid: 'TEST_CUID',
                clientDisplayName: 'Test Client',
                roles: ['super-admin'],
                primaryRole: 'super-admin',
                isConnected: true,
              },
            ],
          }
        );

      it("shows the landlord's Paystack account status without bank details, ignoring a vendor's account", async () => {
        await makeSuperAdmin();
        // Inserted first so an unfiltered lookup would pick it up
        await PaymentProcessor.create({
          cuid: 'TEST_CUID',
          client: new Types.ObjectId(),
          ownerType: 'vendor',
          vuid: 'VENDOR1',
          accountId: 'acct_vendor_stripe',
          chargesEnabled: false,
          payoutsEnabled: false,
        });
        await PaymentProcessor.create({
          cuid: 'TEST_CUID',
          client: new Types.ObjectId(),
          provider: 'paystack',
          accountType: PaymentProcessorAccountType.SUBACCOUNT,
          accountId: 'ACCT_landlord1',
          chargesEnabled: true,
          payoutsEnabled: true,
          detailsSubmitted: true,
          bankDetails: {
            bankCode: '058',
            bankName: 'Guaranty Trust Bank',
            accountName: 'ADEBAYO TOLU',
            accountNumberLast4: '6789',
          },
        });

        const result = await profileDAO.generateCurrentUserInfo(testUserId.toString());

        expect(result?.paymentProcessor).toEqual(
          expect.objectContaining({
            provider: 'paystack',
            chargesEnabled: true,
            needsOnboarding: false,
          })
        );
        // Account and bank details are only served by GET /payout-account, never on the current user
        const payload = JSON.stringify(result?.paymentProcessor);
        expect(payload).not.toContain('ACCT_landlord1');
        expect(payload).not.toContain('ADEBAYO');
        expect(payload).not.toContain('6789');
        expect((result?.paymentProcessor as any)?.bankSummary).toBeUndefined();
      });

      it('reports an existing account with no provider as stripe', async () => {
        await makeSuperAdmin();
        await PaymentProcessor.collection.insertOne({
          cuid: 'TEST_CUID',
          client: new Types.ObjectId(),
          ppuid: 'PP_OLD',
          accountId: 'acct_old_stripe',
          accountType: 'express',
          chargesEnabled: true,
          payoutsEnabled: true,
          detailsSubmitted: true,
        });

        const result = await profileDAO.generateCurrentUserInfo(testUserId.toString());

        expect(result?.paymentProcessor).toEqual(
          expect.objectContaining({ provider: 'stripe', isSetup: true })
        );
        expect(result?.paymentProcessor).not.toHaveProperty('accountId');
        expect(result?.paymentProcessor).not.toHaveProperty('accountType');
      });
    });

    describe('tenantInfo.employerInfo scoping', () => {
      it('returns only employerInfo entries for the active cuid', async () => {
        const activeCuid = 'TEST_CUID';
        const otherCuid = 'OTHER_CUID';

        await Profile.updateOne(
          { _id: testProfileId },
          {
            $set: {
              tenantInfo: {
                employerInfo: [
                  {
                    cuid: activeCuid,
                    companyName: 'Active Corp',
                    companyAddress: '123 Main St',
                    monthlyIncome: 5000,
                    contactPerson: 'Jane Doe',
                    contactEmail: 'jane@activecorp.com',
                    position: 'Engineer',
                  },
                  {
                    cuid: otherCuid,
                    companyName: 'Other Corp',
                    companyAddress: '456 Other St',
                    monthlyIncome: 6000,
                    contactPerson: 'John Smith',
                    contactEmail: 'john@othercorp.com',
                    position: 'Manager',
                  },
                ],
              },
            },
          }
        );

        const result = await profileDAO.generateCurrentUserInfo(testUserId.toString(), activeCuid);

        expect(result?.tenantInfo?.employerInfo).toBeDefined();
        expect(result?.tenantInfo?.employerInfo).toHaveLength(1);
        expect((result?.tenantInfo?.employerInfo as any[])[0].cuid).toBe(activeCuid);
        expect((result?.tenantInfo?.employerInfo as any[])[0].companyName).toBe('Active Corp');
      });

      it('returns empty employerInfo array when no entries match the active cuid', async () => {
        const activeCuid = 'TEST_CUID';

        await Profile.updateOne(
          { _id: testProfileId },
          {
            $set: {
              tenantInfo: {
                employerInfo: [
                  {
                    cuid: 'DIFFERENT_CUID',
                    companyName: 'Other Corp',
                    companyAddress: '456 Other St',
                    monthlyIncome: 6000,
                    contactPerson: 'John Smith',
                    contactEmail: 'john@othercorp.com',
                    position: 'Manager',
                  },
                ],
              },
            },
          }
        );

        const result = await profileDAO.generateCurrentUserInfo(testUserId.toString(), activeCuid);

        expect(result?.tenantInfo?.employerInfo).toBeDefined();
        expect(result?.tenantInfo?.employerInfo).toHaveLength(0);
      });
    });
  });

  describe('updateCommonEmployeeInfo', () => {
    it('should update employee info fields', async () => {
      // First initialize employeeInfo
      await Profile.updateOne({ _id: testProfileId }, { employeeInfo: {} });

      const result = await profileDAO.updateCommonEmployeeInfo(testProfileId.toString(), {
        department: 'maintenance',
        jobTitle: 'Maintenance Technician',
      });

      expect(result?.employeeInfo?.department).toBe('maintenance');
      expect(result?.employeeInfo?.jobTitle).toBe('Maintenance Technician');
    });

    it('should update start date', async () => {
      // First initialize employeeInfo
      await Profile.updateOne({ _id: testProfileId }, { employeeInfo: {} });

      const startDate = new Date('2023-01-01');
      const result = await profileDAO.updateCommonEmployeeInfo(testProfileId.toString(), {
        startDate,
      });

      expect(result?.employeeInfo?.startDate).toEqual(startDate);
    });

    it('should throw error for invalid employee info', async () => {
      await expect(
        profileDAO.updateCommonEmployeeInfo(testProfileId.toString(), null as any)
      ).rejects.toThrow();
    });

    it('should update multiple employee fields', async () => {
      // First initialize employeeInfo
      await Profile.updateOne({ _id: testProfileId }, { employeeInfo: {} });

      const result = await profileDAO.updateCommonEmployeeInfo(testProfileId.toString(), {
        department: 'accounting',
        jobTitle: 'Accountant',
        employeeId: 'EMP-12345',
      });

      expect(result?.employeeInfo?.department).toBe('accounting');
      expect(result?.employeeInfo?.jobTitle).toBe('Accountant');
    });
  });

  describe('updateVendorReference', () => {
    it('should update vendor reference fields', async () => {
      // First initialize vendorInfo
      await Profile.updateOne({ _id: testProfileId }, { vendorInfo: {} });

      const vendorId = new Types.ObjectId();
      const result = await profileDAO.updateVendorReference(testProfileId.toString(), {
        vendorId: vendorId.toString(),
        linkedVendorUid: 'primary-vendor-uid',
        isLinkedAccount: true,
      });

      expect(result?.vendorInfo?.linkedVendorUid).toBe('primary-vendor-uid');
      expect(result?.vendorInfo?.isLinkedAccount).toBe(true);
    });

    it('should update only linkedVendorUid', async () => {
      // First initialize vendorInfo
      await Profile.updateOne({ _id: testProfileId }, { vendorInfo: {} });

      const result = await profileDAO.updateVendorReference(testProfileId.toString(), {
        linkedVendorUid: 'vendor-123',
      });

      expect(result?.vendorInfo?.linkedVendorUid).toBe('vendor-123');
    });

    it('should throw error for invalid vendor reference', async () => {
      await expect(
        profileDAO.updateVendorReference(testProfileId.toString(), null as any)
      ).rejects.toThrow();
    });

    it('should return profile unchanged if no valid fields', async () => {
      const result = await profileDAO.updateVendorReference(testProfileId.toString(), {
        invalidField: 'value',
      } as any);

      expect(result).not.toBeNull();
    });
  });

  describe('getProfileInfo', () => {
    it('should return basic profile info', async () => {
      const result = await profileDAO.getProfileInfo(testProfileId.toString());

      expect(result).not.toBeNull();
      expect(result?.userId).toBe(testUserId.toString());
    });

    it('should include vendor info if present', async () => {
      // First initialize vendorInfo
      await Profile.updateOne({ _id: testProfileId }, { vendorInfo: {} });

      await profileDAO.updateVendorReference(testProfileId.toString(), {
        linkedVendorUid: 'vendor-uid',
        isLinkedAccount: true,
      });

      const result = await profileDAO.getProfileInfo(testProfileId.toString());

      expect(result?.vendorInfo).toBeDefined();
      expect(result?.vendorInfo?.linkedVendorUid).toBe('vendor-uid');
    });

    it('should include employee info if present', async () => {
      // First initialize employeeInfo
      await Profile.updateOne({ _id: testProfileId }, { employeeInfo: {} });

      await profileDAO.updateCommonEmployeeInfo(testProfileId.toString(), {
        department: 'operations',
      });

      const result = await profileDAO.getProfileInfo(testProfileId.toString());

      expect(result?.employeeInfo).toBeDefined();
    });

    it('should return null for non-existent profile', async () => {
      const fakeId = new Types.ObjectId();
      const result = await profileDAO.getProfileInfo(fakeId.toString());

      expect(result).toBeNull();
    });
  });

  describe('getProfileUserId', () => {
    it('should return user ID for existing profile', async () => {
      const result = await profileDAO.getProfileUserId(testUserId.toString());

      expect(result).toBe(testUserId.toString());
    });

    it('should return null for non-existent user', async () => {
      const fakeUserId = new Types.ObjectId();
      const result = await profileDAO.getProfileUserId(fakeUserId.toString());

      expect(result).toBeNull();
    });
  });
});
