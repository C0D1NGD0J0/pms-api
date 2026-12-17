import bcrypt from 'bcryptjs';
import { Types } from 'mongoose';
import { NotFoundError } from '@shared/customErrors';
import { Profile, Client, User } from '@models/index';
import { AuthService } from '@services/auth/auth.service';
import { ROLES } from '@shared/constants/roles.constants';
import { ProfileDAO, ClientDAO, UserDAO } from '@dao/index';
import { VendorService } from '@services/vendor/vendor.service';
import { clearTestDatabase, createTestClient, createTestUser } from '@tests/helpers';
import { mockTokenService, mockQueueFactory, mockAuthCache } from '@tests/setup/externalMocks';

describe('AuthService Integration Tests', () => {
  let authService: AuthService;
  let userDAO: UserDAO;
  let clientDAO: ClientDAO;
  let profileDAO: ProfileDAO;
  let vendorService: VendorService;

  beforeAll(async () => {
    userDAO = new UserDAO({ userModel: User });
    clientDAO = new ClientDAO({ clientModel: Client, userModel: User });
    profileDAO = new ProfileDAO({ profileModel: Profile });

    vendorService = new VendorService({
      vendorDAO: {} as any,
      userDAO,
      profileDAO,
      queueFactory: mockQueueFactory as any,
      emitterService: {} as any,
    } as any);

    const mockSubscriptionService = {
      createSubscription: jest.fn().mockResolvedValue({
        success: true,
        data: { suid: 'test-subscription-id' },
      }),
    };

    authService = new AuthService({
      webAuthnService: {} as any,
      subscriptionDAO: {} as any,
      userDAO,
      clientDAO,
      profileDAO,
      queueFactory: mockQueueFactory as any,
      tokenService: mockTokenService as any,
      authCache: mockAuthCache as any,
      userCache: { invalidateUserDetail: jest.fn().mockResolvedValue(undefined) } as any,
      vendorService,
      subscriptionService: mockSubscriptionService as any,
      emitterService: { on: jest.fn(), emit: jest.fn() } as any,
      leaseDAO: {} as any,
      paymentProcessorDAO: {} as any,
      paymentGatewayService: {} as any,
      paystackService: {} as any,
      paymentService: {} as any,
      twilioService: {} as any,
      featureFlagService: { isEnabled: jest.fn().mockReturnValue(false) } as any,
    });
  });

  beforeEach(async () => {
    await clearTestDatabase();
    jest.clearAllMocks();
  });

  describe('signup', () => {
    it('should create new user and client in database', async () => {
      const signupData = {
        email: `test-${Date.now()}@example.com`,
        password: 'SecurePassword123!',
        firstName: 'John',
        lastName: 'Doe',
        displayName: 'Test Company',
        phoneNumber: '+1234567890',
        lang: 'en',
        location: 'New York, United States',
        termsAccepted: true,
        accountType: {
          planName: 'growth',
          planId: 'plan_starter',
          billingInterval: 'monthly' as const,
          category: 'individual' as const,
          isEnterpriseAccount: false,
        },
      };

      const result = await authService.signup(signupData);

      expect(result.success).toBe(true);
      expect(result.data).toBeNull();

      const savedUser = await User.findOne({ email: signupData.email }).select('+activationToken');
      expect(savedUser).not.toBeNull();
      expect(savedUser!.email).toBe(signupData.email);
      expect(savedUser!.isActive).toBe(false);
      expect(savedUser!.uid).toBeDefined();
      expect(savedUser!.activationToken).toBeDefined();

      const savedClient = await Client.findOne({ displayName: signupData.displayName });
      expect(savedClient).not.toBeNull();
      expect(savedClient!.displayName).toBe(signupData.displayName);
      expect(savedClient!.cuid).toBeDefined();

      expect(savedUser!.cuids).toHaveLength(1);
      expect(savedUser!.cuids[0].cuid).toBe(savedClient!.cuid);
      expect(savedUser!.cuids[0].roles).toContain(ROLES.SUPER_ADMIN);
      expect(savedUser!.activecuid).toBe(savedClient!.cuid);

      const savedProfile = await Profile.findOne({ user: savedUser!._id });
      expect(savedProfile).not.toBeNull();
      expect(savedProfile!.personalInfo.firstName).toBe(signupData.firstName);
      expect(savedProfile!.personalInfo.lastName).toBe(signupData.lastName);
    });

    it('should reject duplicate email addresses', async () => {
      const email = `duplicate-${Date.now()}@example.com`;

      const client = await createTestClient();
      await createTestUser(client.cuid, { email });

      const signupData = {
        email,
        password: 'SecurePassword123!',
        firstName: 'Jane',
        lastName: 'Doe',
        displayName: 'Another Company',
        phoneNumber: '+1234567890',
        lang: 'en',
        location: 'New York, United States',
        termsAccepted: true,
        accountType: {
          planName: 'growth',
          planId: 'plan_starter',
          billingInterval: 'monthly' as const,
          category: 'individual' as const,
          isEnterpriseAccount: false,
        },
      };

      await expect(authService.signup(signupData)).rejects.toThrow();

      // Verify only ONE user with this email exists
      const users = await User.find({ email });
      expect(users).toHaveLength(1);
    });

    it('should hash password before storing', async () => {
      const plainPassword = 'SecurePassword123!';
      const signupData = {
        email: `password-test-${Date.now()}@example.com`,
        password: plainPassword,
        firstName: 'Password',
        lastName: 'Test',
        displayName: 'Password Test Company',
        phoneNumber: '+1234567890',
        lang: 'en',
        location: 'New York, United States',
        termsAccepted: true,
        accountType: {
          planName: 'growth',
          planId: 'plan_starter',
          billingInterval: 'monthly' as const,
          category: 'individual' as const,
          isEnterpriseAccount: false,
        },
      };

      await authService.signup(signupData);

      const savedUser = await User.findOne({ email: signupData.email }).select('+password');
      expect(savedUser!.password).not.toBe(plainPassword);
      expect(savedUser!.password.length).toBeGreaterThan(20); // Bcrypt hash length

      // Verify password can be verified
      const isValid = await bcrypt.compare(plainPassword, savedUser!.password);
      expect(isValid).toBe(true);
    });

    it('should allow business account with personal plan', async () => {
      const signupData = {
        email: `business-${Date.now()}@example.com`,
        password: 'SecurePassword123!',
        firstName: 'Business',
        lastName: 'Owner',
        displayName: 'Small Business LLC',
        phoneNumber: '+1234567890',
        lang: 'en',
        location: 'New York, United States',
        termsAccepted: true,
        accountType: {
          planName: 'essential',
          planId: 'price_1234567890abcd',
          billingInterval: 'monthly',
          category: 'business',
          isEnterpriseAccount: true,
        },
        companyProfile: {
          tradingName: 'Small Business LLC',
          legalEntityName: 'Small Business Limited Liability Company',
          companyEmail: 'info@smallbusiness.com',
          companyAddress: '456 Business Ave, New York, NY 10001',
          companyPhone: '+12125551234',
        },
      };

      const result = await authService.signup(signupData as any);

      expect(result.success).toBe(true);

      const savedClient = await Client.findOne({ displayName: signupData.displayName });
      expect(savedClient).not.toBeNull();
      expect(savedClient!.accountType.category).toBe('business');
      expect(savedClient!.accountType.isEnterpriseAccount).toBe(true);
      expect(savedClient!.companyProfile?.tradingName).toBe('Small Business LLC');
    });
  });

  describe('login', () => {
    it('should successfully login with valid credentials', async () => {
      // Arrange: Create test user with known password
      const client = await createTestClient();
      const password = 'TestPassword123!';
      // Pass plain password - pre-save hook will hash it

      const user = await createTestUser(client.cuid, {
        email: `login-test-${Date.now()}@example.com`,
        password: password, // Plain password - will be hashed by pre-save hook
        cuids: [
          {
            cuid: client.cuid,
            roles: [ROLES.STAFF],
            isConnected: true,
            clientDisplayName: client.displayName,
          },
        ],
        activecuid: client.cuid,
      });

      // Mock profileDAO response
      const mockCurrentUser = {
        uid: user.uid,
        email: user.email,
        fullname: 'Test User',
        activecuid: client.cuid,
        roles: [ROLES.STAFF],
      };
      jest.spyOn(profileDAO, 'generateCurrentUserInfo').mockResolvedValue(mockCurrentUser as any);

      const loginData = {
        email: user.email,
        password: password,
        rememberMe: false,
      };

      // Act
      const result = await authService.login(loginData);

      // Assert
      expect(result.success).toBe(true);
      expect(result.data.accessToken).toBe('mock-access-token');
      expect(result.data.refreshToken).toBe('mock-refresh-token');
      expect(result.data.activeAccount).toBeDefined();
      expect(result.data.activeAccount.cuid).toBe(client.cuid);
      expect(mockTokenService.createJwtTokens).toHaveBeenCalled();
      expect(mockAuthCache.saveRefreshToken).toHaveBeenCalled();
      expect(mockAuthCache.saveCurrentUser).toHaveBeenCalled();
    });

    it('should reject invalid email', async () => {
      const loginData = {
        email: 'nonexistent@example.com',
        password: 'password123',
        rememberMe: false,
      };

      await expect(authService.login(loginData)).rejects.toThrow(NotFoundError);
    });

    it('should reject incorrect password', async () => {
      const client = await createTestClient();
      const correctPassword = 'CorrectPassword123!';
      // Pass plain password - will be hashed by pre-save hook

      const user = await createTestUser(client.cuid, {
        email: `password-reject-${Date.now()}@example.com`,
        password: correctPassword,
      });

      const loginData = {
        email: user.email,
        password: 'WrongPassword123!',
        rememberMe: false,
      };

      await expect(authService.login(loginData)).rejects.toThrow(NotFoundError);
    });

    it('should reject inactive user login', async () => {
      const client = await createTestClient();
      const password = 'TestPassword123!';

      const user = await createTestUser(client.cuid, {
        email: `inactive-${Date.now()}@example.com`,
        password: password,
        isActive: false, // Inactive user
      });

      const loginData = {
        email: user.email,
        password: password,
        rememberMe: false,
      };

      await expect(authService.login(loginData)).rejects.toThrow();
    });

    it('should select correct active client on login', async () => {
      // Create user with multiple clients
      const client1 = await createTestClient();
      const client2 = await createTestClient();

      const password = 'TestPassword123!';

      const user = await createTestUser(client1.cuid, {
        email: `multi-client-${Date.now()}@example.com`,
        password: password,
        cuids: [
          {
            cuid: client1.cuid,
            roles: [ROLES.STAFF],
            isConnected: true,
            clientDisplayName: client1.displayName,
          },
          {
            cuid: client2.cuid,
            roles: [ROLES.ADMIN],
            isConnected: true,
            clientDisplayName: client2.displayName,
          },
        ],
        activecuid: client1.cuid, // Client1 is active
      });

      const mockCurrentUser = {
        uid: user.uid,
        email: user.email,
        activecuid: client1.cuid,
      };
      jest.spyOn(profileDAO, 'generateCurrentUserInfo').mockResolvedValue(mockCurrentUser as any);

      const result = await authService.login({
        email: user.email,
        password: password,
        rememberMe: false,
      });

      expect(result.success).toBe(true);
      expect(result.data.activeAccount.cuid).toBe(client1.cuid);
    });
  });

  describe('switchAccount', () => {
    it('should switch user to different client account', async () => {
      // Create user with access to multiple clients
      const client1 = await createTestClient();
      const client2 = await createTestClient();

      const user = await createTestUser(client1.cuid, {
        cuids: [
          {
            cuid: client1.cuid,
            roles: [ROLES.STAFF],
            isConnected: true,
            clientDisplayName: client1.displayName,
          },
          {
            cuid: client2.cuid,
            roles: [ROLES.MANAGER],
            isConnected: true,
            clientDisplayName: client2.displayName,
          },
        ],
        activecuid: client1.cuid,
      });

      const mockCurrentUser = {
        uid: user.uid,
        email: user.email,
        activecuid: client2.cuid,
        roles: [ROLES.MANAGER],
      };
      jest.spyOn(profileDAO, 'generateCurrentUserInfo').mockResolvedValue(mockCurrentUser as any);

      const result = await authService.switchActiveAccount(user._id.toString(), client2.cuid);

      expect(result.success).toBe(true);
      expect(result.data.activeAccount.cuid).toBe(client2.cuid);

      // Verify activecuid updated in database
      const updatedUser = await User.findById(user._id);
      expect(updatedUser!.activecuid).toBe(client2.cuid);
    });

    it('should reject switching to unauthorized client', async () => {
      const client1 = await createTestClient();
      const client2 = await createTestClient(); // User has NO access to this

      const user = await createTestUser(client1.cuid, {
        cuids: [
          {
            cuid: client1.cuid,
            roles: [ROLES.STAFF],
            isConnected: true,
            clientDisplayName: client1.displayName,
          },
        ],
        activecuid: client1.cuid,
      });

      await expect(
        authService.switchActiveAccount(
          user._id.toString(),
          client2.cuid // No access
        )
      ).rejects.toThrow();
    });
  });

  describe('refreshToken', () => {
    it('should generate new tokens with valid refresh token', async () => {
      const client = await createTestClient();
      const user = await createTestUser(client.cuid, {
        isActive: true,
        cuids: [
          {
            cuid: client.cuid,
            roles: [ROLES.STAFF],
            isConnected: true,
            clientDisplayName: client.displayName,
          },
        ],
      });
      const userId = user._id.toString();
      const refreshToken = 'valid-refresh-token';

      // Decode happens first now (to extract cuid for scoped cache key)
      mockTokenService.verifyJwtToken.mockResolvedValueOnce({
        success: true,
        data: { sub: userId, rememberMe: false, cuid: client.cuid },
      });
      // Stored token must match the presented one (replay detection)
      mockAuthCache.getRefreshToken.mockResolvedValueOnce({ success: true, data: refreshToken });
      mockAuthCache.saveRefreshToken.mockResolvedValueOnce({ success: true });

      const result = await authService.refreshToken({ refreshToken });

      expect(result.success).toBe(true);
      expect(result.data.accessToken).toBe('mock-access-token');
      expect(result.data.refreshToken).toBe('mock-refresh-token');
      expect(mockTokenService.createJwtTokens).toHaveBeenCalled();
    });

    it('should revoke the session when a stale refresh token is replayed', async () => {
      const userId = new Types.ObjectId().toString();
      mockTokenService.verifyJwtToken.mockResolvedValueOnce({
        success: true,
        data: { sub: userId, rememberMe: false, cuid: 'cuid-1' },
      });
      mockAuthCache.getRefreshToken.mockResolvedValueOnce({
        success: true,
        data: 'newer-rotated-token',
      });

      await expect(authService.refreshToken({ refreshToken: 'stale-token' })).rejects.toThrow();
      expect(mockAuthCache.invalidateUserSession).toHaveBeenCalledWith(userId, 'cuid-1');
    });

    it('should reject invalid refresh token', async () => {
      const refreshToken = 'invalid-token';

      // Decode fails first — no Redis lookup needed
      mockTokenService.verifyJwtToken.mockResolvedValueOnce({ success: false });

      await expect(authService.refreshToken({ refreshToken })).rejects.toThrow();
    });

    it('should reject when token not found in cache', async () => {
      const userId = 'user-123';
      const refreshToken = 'valid-but-not-in-cache-token';

      mockTokenService.verifyJwtToken.mockResolvedValueOnce({
        success: true,
        data: { sub: userId, rememberMe: false, cuid: 'test-cuid' },
      });
      mockAuthCache.getRefreshToken.mockResolvedValueOnce({ success: false });

      await expect(authService.refreshToken({ refreshToken })).rejects.toThrow();
    });
  });

  describe('getTokenUser', () => {
    it('should return user for valid access token', async () => {
      const client = await createTestClient();
      const user = await createTestUser(client.cuid, {
        isActive: true,
        cuids: [
          {
            cuid: client.cuid,
            roles: [ROLES.STAFF],
            isConnected: true,
            clientDisplayName: client.displayName,
          },
        ],
      });

      mockTokenService.verifyJwtToken.mockResolvedValueOnce({
        success: true,
        data: { sub: user._id.toString(), cuid: client.cuid },
      });

      const result = await authService.getTokenUser('valid-token');

      expect(result.success).toBe(true);
      expect(result.data).toBeNull();
    });

    it('should reject invalid access token', async () => {
      mockTokenService.verifyJwtToken.mockResolvedValueOnce({ success: false });

      await expect(authService.getTokenUser('invalid-token')).rejects.toThrow();
    });

    it('should reject token for inactive user', async () => {
      const client = await createTestClient();
      const user = await createTestUser(client.cuid, { isActive: false });

      mockTokenService.verifyJwtToken.mockResolvedValueOnce({
        success: true,
        data: { sub: user._id.toString(), cuid: client.cuid },
      });

      await expect(authService.getTokenUser('token')).rejects.toThrow();
    });

    it('should reject token for disconnected client', async () => {
      const client = await createTestClient();
      const user = await createTestUser(client.cuid, {
        isActive: true,
        cuids: [
          {
            cuid: client.cuid,
            roles: [ROLES.STAFF],
            isConnected: false,
            clientDisplayName: client.displayName,
          },
        ],
      });

      mockTokenService.verifyJwtToken.mockResolvedValueOnce({
        success: true,
        data: { sub: user._id.toString(), cuid: client.cuid },
      });

      await expect(authService.getTokenUser('token')).rejects.toThrow();
    });
  });

  describe('getCurrentUser', () => {
    it('should generate and cache current user info', async () => {
      const client = await createTestClient();
      const user = await createTestUser(client.cuid);

      const mockCurrentUser = {
        uid: user.uid,
        email: user.email,
        activecuid: client.cuid,
      };
      jest
        .spyOn(profileDAO, 'generateCurrentUserInfo')
        .mockResolvedValueOnce(mockCurrentUser as any);
      mockAuthCache.saveCurrentUser.mockResolvedValueOnce({ success: true });

      const result = await authService.getCurrentUser(user._id.toString());

      expect(result.success).toBe(true);
      expect(result.data).toEqual(mockCurrentUser);
      expect(mockAuthCache.saveCurrentUser).toHaveBeenCalled();
    });

    it('should reject for non-existent user', async () => {
      jest.spyOn(profileDAO, 'generateCurrentUserInfo').mockResolvedValueOnce(null);

      await expect(authService.getCurrentUser('non-existent-id')).rejects.toThrow();
    });
  });

  describe('logout', () => {
    it('should invalidate user session with valid access token', async () => {
      const userId = 'user-123';
      const cuid = 'test-cuid';
      const accessToken = 'valid-access-token';

      mockTokenService.verifyJwtToken.mockResolvedValueOnce({
        success: true,
        data: { sub: userId, cuid },
      });
      mockAuthCache.invalidateUserSession.mockResolvedValueOnce({ success: true });

      const result = await authService.logout(accessToken);

      expect(result.success).toBe(true);
      expect(mockAuthCache.invalidateUserSession).toHaveBeenCalledWith(userId, cuid);
    });

    it('should reject logout with invalid token', async () => {
      mockTokenService.verifyJwtToken.mockResolvedValueOnce({ success: false });

      await expect(authService.logout('invalid-token')).rejects.toThrow();
    });
  });

  describe('accountActivation', () => {
    const consentData = { firstName: 'Jane', lastName: 'Doe' };

    it('should activate account with valid token and consent data', async () => {
      const client = await createTestClient();
      const user = await createTestUser(client.cuid, {
        email: `activate-${Date.now()}@example.com`,
        isActive: false,
      });

      await User.findByIdAndUpdate(user._id, {
        isEmailVerified: false,
        activationToken: 'valid-activation-token',
        activationTokenExpiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
      });

      const result = await authService.accountActivation('valid-activation-token', consentData);

      expect(result.success).toBe(true);

      const activatedUser = await User.findById(user._id);
      expect(activatedUser!.isActive).toBe(true);
      expect(activatedUser!.activationToken).toBeFalsy();
    });

    it('should persist consent data on activation', async () => {
      const client = await createTestClient();
      const user = await createTestUser(client.cuid, {
        email: `consent-${Date.now()}@example.com`,
        isActive: false,
      });

      await User.findByIdAndUpdate(user._id, {
        activationToken: 'consent-test-token',
        activationTokenExpiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
      });

      await authService.accountActivation('consent-test-token', consentData);

      const activatedUser = await User.findById(user._id);
      expect(activatedUser!.consent?.acceptedBy).toBe('Jane Doe');
      expect(activatedUser!.consent?.acceptedOn).toBeInstanceOf(Date);
    });

    it('should reject invalid activation token', async () => {
      await expect(authService.accountActivation('invalid-token', consentData)).rejects.toThrow();
    });

    it('should reject expired activation token', async () => {
      const client = await createTestClient();
      const activationToken = 'expired-token';

      await User.create({
        uid: `uid-${Date.now()}`,
        email: `expired-${Date.now()}@example.com`,
        password: '$2b$10$hashedPassword',
        isActive: false,
        activationToken,
        activationTokenExpiresAt: new Date(Date.now() - 1000),
        cuids: [
          {
            cuid: client.cuid,
            roles: [ROLES.ADMIN],
            isConnected: true,
            clientDisplayName: client.displayName,
          },
        ],
        activecuid: client.cuid,
      });

      await expect(authService.accountActivation(activationToken, consentData)).rejects.toThrow();
    });
  });

  describe('sendActivationLink', () => {
    const createPendingSignup = async (isActive: boolean) => {
      const client = await createTestClient();
      const user = await createTestUser(client.cuid, {
        email: `resend-${Date.now()}@example.com`,
        isActive,
      });
      await Profile.create({
        puid: `puid-${Date.now()}`,
        user: user._id,
        personalInfo: {
          firstName: 'Test',
          lastName: 'User',
          displayName: 'Test User',
          location: 'US',
        },
      });
      return user;
    };

    it('emails a fresh link to an account waiting for activation, without returning it', async () => {
      const user = await createPendingSignup(false);

      const result = await authService.sendActivationLink(user.email);

      expect(result.success).toBe(true);
      expect(mockQueueFactory.getQueue).toHaveBeenCalled();
      // The link must only reach the inbox — returning it would let anyone activate the account
      expect(result.data).toBeUndefined();
      expect(JSON.stringify(result)).not.toContain('account_activation');
    });

    it('answers the same for an unknown email and sends nothing', async () => {
      const result = await authService.sendActivationLink('nonexistent@example.com');

      expect(result.success).toBe(true);
      expect(mockQueueFactory.getQueue).not.toHaveBeenCalled();
    });

    it('sends nothing to an account that is already active', async () => {
      const user = await createPendingSignup(true);

      const result = await authService.sendActivationLink(user.email);

      expect(result.success).toBe(true);
      expect(mockQueueFactory.getQueue).not.toHaveBeenCalled();
    });
  });

  describe('forgotPassword', () => {
    it('should send password reset email', async () => {
      const client = await createTestClient();
      const user = await createTestUser(client.cuid, {
        email: `forgot-${Date.now()}@example.com`,
        isActive: true,
      });

      await Profile.create({
        puid: `puid-${Date.now()}`,
        user: user._id,
        personalInfo: {
          firstName: 'Test',
          lastName: 'User',
          displayName: 'Test User',
          location: 'US',
        },
      });

      const result = await authService.forgotPassword(user.email);

      expect(result.success).toBe(true);

      const updatedUser = await User.findById(user._id).select('+passwordResetToken');
      expect(updatedUser!.passwordResetToken).toBeDefined();
    });

    it('should return a generic success for a non-existent email (no account enumeration)', async () => {
      const result = await authService.forgotPassword('nonexistent@example.com');

      expect(result.success).toBe(true);
      expect(result.data).toBeNull();
    });
  });

  describe('resetPassword', () => {
    it('should reset password with valid token', async () => {
      const client = await createTestClient();
      const user = await createTestUser(client.cuid, {
        email: `reset-${Date.now()}@example.com`,
        isActive: true,
      });

      await Profile.create({
        puid: `puid-${Date.now()}`,
        user: user._id,
        personalInfo: {
          firstName: 'Test',
          lastName: 'User',
          displayName: 'Test User',
          location: 'US',
        },
      });

      await authService.forgotPassword(user.email);

      const userWithToken = await User.findById(user._id).select('+passwordResetToken');
      const resetToken = userWithToken!.passwordResetToken;

      const newPassword = 'NewPassword123!';
      const result = await authService.resetPassword(resetToken!, newPassword);

      expect(result.success).toBe(true);

      const updatedUser = await User.findById(user._id).select('+password +passwordResetToken');
      expect(updatedUser!.password).not.toBe(user.password);
      expect(updatedUser!.passwordResetToken).toBeFalsy();

      const isValid = await bcrypt.compare(newPassword, updatedUser!.password);
      expect(isValid).toBe(true);
    });

    it('should reject invalid reset token', async () => {
      await expect(authService.resetPassword('invalid-token', 'NewPassword123!')).rejects.toThrow();
    });

    it('should reject expired reset token', async () => {
      const client = await createTestClient();
      const user = await createTestUser(client.cuid, {
        email: `expired-reset-${Date.now()}@example.com`,
        isActive: true,
      });

      await User.findByIdAndUpdate(user._id, {
        passwordResetToken: 'some-expired-token',
        passwordResetExpires: new Date(Date.now() - 1000),
      });

      await expect(
        authService.resetPassword('some-expired-token', 'NewPassword123!')
      ).rejects.toThrow();
    });
  });

  describe('completeOnboarding', () => {
    const onboardingBody = {
      policies: {
        tos: { accepted: true as const },
        privacy: { accepted: true as const },
        marketing: { accepted: false },
      },
    };

    it('should update profile policies and clear the onboarding flag', async () => {
      const client = await createTestClient();
      const user = await createTestUser(client.cuid, {
        email: `onboarding-${Date.now()}@example.com`,
        cuids: [
          {
            cuid: client.cuid,
            roles: [ROLES.STAFF],
            isConnected: true,
            requiresOnboarding: true,
            clientDisplayName: client.displayName,
          },
        ],
      });

      await Profile.create({
        puid: `puid-${Date.now()}`,
        user: user._id,
        personalInfo: {
          firstName: 'Jane',
          lastName: 'Doe',
          displayName: 'Jane Doe',
          location: 'US',
        },
      });

      const result = await authService.completeOnboarding(
        user._id.toString(),
        client.cuid,
        onboardingBody
      );

      expect(result.success).toBe(true);

      // requiresOnboarding cleared
      const updatedUser = await User.findById(user._id);
      const cuidEntry = updatedUser!.cuids.find((c) => c.cuid === client.cuid);
      expect(cuidEntry!.requiresOnboarding).toBe(false);

      // consent recorded
      expect(updatedUser!.consent?.acceptedBy).toBe('Jane Doe');
      expect(updatedUser!.consent?.acceptedOn).toBeInstanceOf(Date);
    });

    it('clears the onboarding flag without re-stamping consent an invited user already gave', async () => {
      const client = await createTestClient();
      const acceptedOn = new Date('2026-01-15T10:00:00Z');
      const user = await createTestUser(client.cuid, {
        email: `onboarding-invited-${Date.now()}@example.com`,
        cuids: [
          {
            cuid: client.cuid,
            roles: [ROLES.TENANT],
            isConnected: true,
            requiresOnboarding: true,
            clientDisplayName: client.displayName,
          },
        ],
      });
      await User.updateOne(
        { _id: user._id },
        { consent: { acceptedOn, acceptedBy: 'Jordan Lee' } }
      );
      const profile = await Profile.create({
        puid: `puid-inv-${Date.now()}`,
        user: user._id,
        personalInfo: {
          firstName: 'Jordan',
          lastName: 'Lee',
          displayName: 'Jordan Lee',
          location: 'Toronto, Canada',
        },
        policies: {
          tos: { accepted: true, acceptedOn },
          privacy: { accepted: true, acceptedOn },
        },
      });

      const result = await authService.completeOnboarding(user._id.toString(), client.cuid, {});

      expect(result.success).toBe(true);
      const updatedUser = await User.findById(user._id);
      expect(updatedUser!.cuids.find((c) => c.cuid === client.cuid)!.requiresOnboarding).toBe(
        false
      );
      expect(updatedUser!.consent?.acceptedOn).toEqual(acceptedOn);
      const updatedProfile = await Profile.findById(profile._id);
      expect(updatedProfile!.policies?.tos?.acceptedOn).toEqual(acceptedOn);
      expect(updatedProfile!.policies?.privacy?.acceptedOn).toEqual(acceptedOn);
    });

    it('should update profile policies with correct timestamps', async () => {
      const client = await createTestClient();
      const user = await createTestUser(client.cuid, {
        email: `onboarding-policies-${Date.now()}@example.com`,
        cuids: [
          {
            cuid: client.cuid,
            roles: [ROLES.STAFF],
            isConnected: true,
            requiresOnboarding: true,
            clientDisplayName: client.displayName,
          },
        ],
      });

      const profile = await Profile.create({
        puid: `puid-pol-${Date.now()}`,
        user: user._id,
        personalInfo: {
          firstName: 'John',
          lastName: 'Smith',
          displayName: 'John Smith',
          location: 'CA',
        },
      });

      await authService.completeOnboarding(user._id.toString(), client.cuid, {
        ...onboardingBody,
        policies: { ...onboardingBody.policies, marketing: { accepted: true } },
      });

      const updatedProfile = await Profile.findById(profile._id);
      expect(updatedProfile!.policies?.tos?.accepted).toBe(true);
      expect(updatedProfile!.policies?.tos?.acceptedOn).toBeInstanceOf(Date);
      expect(updatedProfile!.policies?.privacy?.accepted).toBe(true);
      expect(updatedProfile!.policies?.privacy?.acceptedOn).toBeInstanceOf(Date);
      expect(updatedProfile!.policies?.marketing?.accepted).toBe(true);
    });

    it('should update password when newPassword is provided', async () => {
      const client = await createTestClient();
      const originalPassword = 'OriginalPass123!';
      const user = await createTestUser(client.cuid, {
        email: `onboarding-pwd-${Date.now()}@example.com`,
        password: originalPassword,
        cuids: [
          {
            cuid: client.cuid,
            roles: [ROLES.STAFF],
            isConnected: true,
            requiresOnboarding: true,
            clientDisplayName: client.displayName,
          },
        ],
      });

      await Profile.create({
        puid: `puid-pwd-${Date.now()}`,
        user: user._id,
        personalInfo: {
          firstName: 'John',
          lastName: 'Smith',
          displayName: 'John Smith',
          location: 'CA',
        },
      });

      const newPassword = 'NewSecure1A!';
      await authService.completeOnboarding(user._id.toString(), client.cuid, {
        ...onboardingBody,
        newPassword,
      });

      const updatedUser = await User.findById(user._id).select('+password');
      const { default: bcrypt } = await import('bcryptjs');
      const isValid = await bcrypt.compare(newPassword, updatedUser!.password);
      expect(isValid).toBe(true);
    });

    it('should throw NotFoundError when profile does not exist', async () => {
      const client = await createTestClient();
      const user = await createTestUser(client.cuid);

      await expect(
        authService.completeOnboarding(user._id.toString(), client.cuid, onboardingBody)
      ).rejects.toThrow();
    });

    it('should update lang and timeZone preferences when provided', async () => {
      const client = await createTestClient();
      const user = await createTestUser(client.cuid, {
        email: `onboarding-prefs-${Date.now()}@example.com`,
        cuids: [
          {
            cuid: client.cuid,
            roles: [ROLES.STAFF],
            isConnected: true,
            requiresOnboarding: true,
            clientDisplayName: client.displayName,
          },
        ],
      });

      const profile = await Profile.create({
        puid: `puid-prefs-${Date.now()}`,
        user: user._id,
        personalInfo: {
          firstName: 'Alice',
          lastName: 'Test',
          displayName: 'Alice Test',
          location: 'US',
        },
      });

      await authService.completeOnboarding(user._id.toString(), client.cuid, {
        ...onboardingBody,
        lang: 'fr',
        timeZone: 'Europe/Paris',
        location: 'Paris',
      });

      const updatedProfile = await Profile.findById(profile._id);
      expect(updatedProfile!.settings?.lang).toBe('fr');
      expect(updatedProfile!.settings?.timeZone).toBe('Europe/Paris');
      expect(updatedProfile!.personalInfo?.location).toBe('Paris');
    });
  });

  describe('verifyClientAccess', () => {
    it('should verify user has access to client', async () => {
      const client = await createTestClient();
      const user = await createTestUser(client.cuid, {
        cuids: [
          {
            cuid: client.cuid,
            roles: [ROLES.STAFF],
            isConnected: true,
            clientDisplayName: client.displayName,
          },
        ],
      });

      const result = await authService.verifyClientAccess(user._id.toString(), client.cuid);

      expect(result.success).toBe(true);
      expect(result.data).toBeNull();
    });

    it('should reject access for unauthorized client', async () => {
      const client1 = await createTestClient();
      const client2 = await createTestClient();

      const user = await createTestUser(client1.cuid, {
        cuids: [
          {
            cuid: client1.cuid,
            roles: [ROLES.STAFF],
            isConnected: true,
            clientDisplayName: client1.displayName,
          },
        ],
      });

      await expect(
        authService.verifyClientAccess(user._id.toString(), client2.cuid)
      ).rejects.toThrow();
    });
  });
});
