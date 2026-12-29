import { envVariables } from '@shared/config';
import { AuthService } from '@services/auth/auth.service';

const makeService = (user: Record<string, any> | null) => {
  const addToEmailQueue = jest.fn();
  const service = new AuthService({
    userDAO: {
      createPasswordResetToken: jest.fn().mockReturnValue(Promise.resolve(undefined)),
      getActiveUserByEmail: jest.fn().mockReturnValue(Promise.resolve(user)),
    },
    queueFactory: { getQueue: jest.fn(() => ({ addToEmailQueue })) },
    emitterService: { emit: jest.fn(), on: jest.fn() },
  } as any);
  return { service, addToEmailQueue };
};

describe('AuthService.forgotPassword', () => {
  const originalFrontendUrl = envVariables.FRONTEND.URL;

  afterEach(() => {
    envVariables.FRONTEND.URL = originalFrontendUrl;
  });

  it('builds the reset link from the configured app address', async () => {
    envVariables.FRONTEND.URL = 'https://app.propertydesk.live';
    const { service, addToEmailQueue } = makeService({
      email: 'tenant@example.com',
      passwordResetToken: 'reset-token-1',
      profile: { fullname: 'Ada Tenant' },
    });

    await service.forgotPassword('tenant@example.com');

    expect(addToEmailQueue).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        to: 'tenant@example.com',
        data: expect.objectContaining({
          resetUrl: 'https://app.propertydesk.live/reset_password/reset-token-1',
        }),
      })
    );
  });

  it('sends nothing for an unknown email but answers the same way', async () => {
    const { service, addToEmailQueue } = makeService(null);

    const result = await service.forgotPassword('nobody@example.com');

    expect(result.success).toBe(true);
    expect(addToEmailQueue).not.toHaveBeenCalled();
  });
});
