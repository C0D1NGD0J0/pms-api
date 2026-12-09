import { AuthController } from '@controllers/AuthController';

const makeController = () => {
  const s3Service = {
    signFileUrls: jest.fn(async (items: { url: string; key: string }[]) =>
      items.map((item) => Object.assign(item, { url: `https://signed/${item.key}` }))
    ),
  };
  const controller = new AuthController({
    authService: {} as any,
    webAuthnService: {} as any,
    userDAO: {} as any,
    s3Service: s3Service as any,
  });
  return { controller, s3Service };
};

const meRequest = (currentuser: Record<string, unknown>) =>
  ({ context: { currentuser: { uid: 'UID1', sub: 'sub-1', ...currentuser } } }) as any;

const makeRes = () => ({ status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() });

describe('AuthController.getCurrentUser — avatar link', () => {
  it('signs the avatar and keeps the S3 key out of the response', async () => {
    const { controller, s3Service } = makeController();
    const res = makeRes();

    await controller.getCurrentUser(
      meRequest({
        avatarUrl: 'https://bucket.s3.amazonaws.com/profile/a.png',
        avatarKey: 'profile/a.png',
      }),
      res as any
    );

    expect(s3Service.signFileUrls).toHaveBeenCalledWith([
      expect.objectContaining({ key: 'profile/a.png' }),
    ]);
    const data = res.json.mock.calls[0][0].data;
    expect(data.avatarUrl).toBe('https://signed/profile/a.png');
    expect(data).not.toHaveProperty('avatarKey');
  });

  it('leaves an empty or keyless avatar alone', async () => {
    const { controller, s3Service } = makeController();
    const res = makeRes();

    await controller.getCurrentUser(meRequest({ avatarUrl: '', avatarKey: '' }), res as any);

    expect(s3Service.signFileUrls).not.toHaveBeenCalled();
    expect(res.json.mock.calls[0][0].data.avatarUrl).toBe('');
  });

  it('signs from the key alone when the stored url is empty', async () => {
    const { controller, s3Service } = makeController();
    const res = makeRes();

    await controller.getCurrentUser(
      meRequest({ avatarUrl: '', avatarKey: 'profile/a.png' }),
      res as any
    );

    expect(s3Service.signFileUrls).toHaveBeenCalledTimes(1);
    expect(res.json.mock.calls[0][0].data.avatarUrl).toBe('https://signed/profile/a.png');
  });
});
