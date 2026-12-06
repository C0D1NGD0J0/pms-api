import { Types } from 'mongoose';

jest.mock('@di/index', () => ({ container: {} }));

import { DSARService } from '@services/dsar/dsar.service';

/**
 * Data retention cron: every expired profile must be read. Anonymised profiles keep their
 * expiry date, so the old fixed page of 50 could be filled by them forever.
 */
describe('DSARService — enforceDataRetention', () => {
  const makeProfiles = (count: number) =>
    Array.from({ length: count }, () => ({
      _id: new Types.ObjectId(),
      user: new Types.ObjectId(),
    }));

  it('reads every expired profile, page after page', async () => {
    const firstPage = makeProfiles(200);
    const secondPage = makeProfiles(30);
    const profileDAO = {
      list: jest
        .fn()
        .mockResolvedValueOnce({ items: firstPage })
        .mockResolvedValueOnce({ items: secondPage }),
    };
    const userDAO = {
      getUserById: jest.fn(async (id: string) => ({
        uid: `UID-${id}`,
        email: 'someone@example.com',
        cuids: [{ cuid: 'C1', isConnected: true }],
      })),
    };
    const service = new DSARService({
      profileDAO,
      userDAO,
      emitterService: { emit: jest.fn(), on: jest.fn() },
    } as any) as any;
    const anonymise = jest.spyOn(service, 'anonymiseUser').mockResolvedValue(undefined);

    await service.enforceDataRetention();

    expect(profileDAO.list).toHaveBeenCalledTimes(2);
    expect(anonymise).toHaveBeenCalledTimes(230);
  });

  it('skips users that are already anonymised', async () => {
    const profileDAO = { list: jest.fn().mockResolvedValue({ items: makeProfiles(1) }) };
    const userDAO = {
      getUserById: jest.fn().mockResolvedValue({
        uid: 'U1',
        email: 'deleted_x@anonymised.invalid',
        cuids: [{ cuid: 'C1', isConnected: true }],
      }),
    };
    const service = new DSARService({
      profileDAO,
      userDAO,
      emitterService: { emit: jest.fn(), on: jest.fn() },
    } as any) as any;
    const anonymise = jest.spyOn(service, 'anonymiseUser').mockResolvedValue(undefined);

    await service.enforceDataRetention();

    expect(anonymise).not.toHaveBeenCalled();
  });
});
