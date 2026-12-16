import { Types } from 'mongoose';
import { Vendor } from '@models/index';
import { VendorDAO } from '@dao/vendorDAO';
import { clearTestDatabase } from '@tests/helpers';
import { ServiceAreaService } from '@services/serviceArea/serviceArea.service';

/** Real $geoNear on the vendors' 2dsphere index: one query for every vendor. */
describe('ServiceAreaService.getVendorDistancesKm (integration)', () => {
  let vendorDAO: VendorDAO;
  let service: ServiceAreaService;
  const TORONTO: [number, number] = [-79.3832, 43.6532];

  const createVendor = (name: string, coordinates?: [number, number]) =>
    vendorDAO.createVendor({
      companyName: name,
      businessType: 'Plumbing',
      registrationNumber: `REG-${name}`,
      isprimaryAccountHolderUserId: true,
      address: {
        street: 'Main St',
        city: 'Somewhere',
        country: 'Canada',
        fullAddress: `${name} address`,
        ...(coordinates ? { computedLocation: { type: 'Point' as const, coordinates } } : {}),
      },
      connectedClients: [
        { cuid: 'CLIENT1', isConnected: true, primaryAccountHolderUserId: new Types.ObjectId() },
      ],
    } as any);

  beforeAll(async () => {
    vendorDAO = new VendorDAO({ vendorModel: Vendor });
    await Vendor.syncIndexes();
    service = new ServiceAreaService({ vendorDAO, geoCoderService: {} } as any);
  });

  beforeEach(async () => {
    await clearTestDatabase();
  });

  it('returns the distance in km for each vendor in one query', async () => {
    const nearby = await createVendor('Nearby', [-79.3832, 43.7]); // ~5 km north
    const far = await createVendor('Far', [-75.6972, 45.4215]); // Ottawa, ~350 km

    const distances = await service.getVendorDistancesKm([nearby._id, far._id], TORONTO);

    expect(distances.get(nearby._id.toString())).toBeGreaterThan(4);
    expect(distances.get(nearby._id.toString())).toBeLessThan(6);
    expect(distances.get(far._id.toString())).toBeGreaterThan(340);
    expect(distances.get(far._id.toString())).toBeLessThan(360);
  });

  it('only includes the vendors asked for', async () => {
    const asked = await createVendor('Asked', [-79.38, 43.65]);
    const other = await createVendor('Other', [-79.39, 43.66]);

    const distances = await service.getVendorDistancesKm([asked._id], TORONTO);

    expect([...distances.keys()]).toEqual([asked._id.toString()]);
    expect(distances.has(other._id.toString())).toBe(false);
  });

  it('returns an empty map without querying when no vendors are given', async () => {
    const aggregate = jest.spyOn(vendorDAO, 'aggregate');

    const distances = await service.getVendorDistancesKm([], TORONTO);

    expect(distances.size).toBe(0);
    expect(aggregate).not.toHaveBeenCalled();
  });
});
