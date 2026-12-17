import { Types } from 'mongoose';
import { PaymentProcessor } from '@models/index';
import { clearTestDatabase } from '@tests/helpers';
import { PaymentProcessorDAO } from '@dao/paymentProcessorDAO';

// Vendor processors also carry the inviting client's cuid, so the client's own processor must
// be picked by ownerType, not by cuid alone.
describe('PaymentProcessorDAO.findClientProcessor', () => {
  let dao: PaymentProcessorDAO;
  const CUID = 'CLIENT_A';

  // Inserted directly so records from before ownerType existed can be created as they are stored
  const insertProcessor = (fields: Record<string, unknown>) =>
    PaymentProcessor.collection.insertOne({
      ppuid: `PP_${new Types.ObjectId().toString()}`,
      cuid: CUID,
      client: new Types.ObjectId(),
      deletedAt: null,
      ...fields,
    });

  beforeAll(() => {
    dao = new PaymentProcessorDAO({ paymentProcessorModel: PaymentProcessor });
  });

  beforeEach(async () => {
    await clearTestDatabase();
  });

  it("returns the client's own processor, not a vendor's that shares the cuid", async () => {
    await insertProcessor({ ownerType: 'vendor', vuid: 'VENDOR_1', accountId: 'acct_vendor' });
    await insertProcessor({ ownerType: 'client', accountId: 'acct_client' });

    const processor = await dao.findClientProcessor(CUID);

    expect(processor?.accountId).toBe('acct_client');
  });

  it('returns null when the only processor with the cuid is a vendor payout account', async () => {
    await insertProcessor({ ownerType: 'vendor', vuid: 'VENDOR_1', accountId: 'acct_vendor' });

    expect(await dao.findClientProcessor(CUID)).toBeNull();
  });

  it('counts an older record with no ownerType as the client processor', async () => {
    await insertProcessor({ accountId: 'acct_legacy' });

    const processor = await dao.findClientProcessor(CUID);

    expect(processor?.accountId).toBe('acct_legacy');
  });

  it('ignores a deleted client processor', async () => {
    await insertProcessor({ ownerType: 'client', accountId: 'acct_gone', deletedAt: new Date() });

    expect(await dao.findClientProcessor(CUID)).toBeNull();
  });
});
