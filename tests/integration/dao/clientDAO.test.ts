import { Types } from 'mongoose';
import { ClientDAO } from '@dao/clientDAO';
import { Client, User } from '@models/index';
import { clearTestDatabase } from '@tests/helpers';
import { ROLES } from '@shared/constants/roles.constants';

describe('ClientDAO Integration Tests', () => {
  let clientDAO: ClientDAO;
  let testAdminId: Types.ObjectId;

  beforeAll(async () => {
    clientDAO = new ClientDAO({ clientModel: Client, userModel: User });
  });

  beforeEach(async () => {
    await clearTestDatabase();
    testAdminId = new Types.ObjectId();

    await User.create({
      _id: testAdminId,
      uid: 'admin-uid',
      email: 'admin@example.com',
      password: 'hashed',
      activecuid: 'TEST_CUID',
      cuids: [
        {
          cuid: 'TEST_CUID',
          clientDisplayName: 'Test Client',
          roles: [ROLES.SUPER_ADMIN],
          isConnected: true,
        },
      ],
    });
  });

  describe('createClient', () => {
    it('should create client with auto-generated cuid', async () => {
      const client = await clientDAO.createClient({
        displayName: 'Test Company',
        accountAdmin: testAdminId,
        accountType: { category: 'individual', isEnterpriseAccount: false },
      });

      expect(client).toBeDefined();
      expect(client.cuid).toBeDefined();
      expect(client.displayName).toBe('Test Company');
    });

    it('should use provided cuid if given', async () => {
      const client = await clientDAO.createClient({
        cuid: 'CUSTOM_CUID',
        displayName: 'Custom Company',
        accountAdmin: testAdminId,
        accountType: { category: 'individual', isEnterpriseAccount: false },
      });

      expect(client.cuid).toBe('CUSTOM_CUID');
    });
  });

  describe('hasLinkedAccount', () => {
    const ownerId = new Types.ObjectId();
    const insertAccount = (cuid: string, subscription?: Types.ObjectId) =>
      Client.collection.insertOne({
        cuid,
        displayName: cuid,
        accountAdmin: ownerId,
        ...(subscription && { subscription }),
      });

    it('is true for the first account once the owner has a linked account', async () => {
      await insertAccount('FIRST_ACCT');
      await insertAccount('LINKED_ACCT', new Types.ObjectId());
      const first = await Client.findOne({ cuid: 'FIRST_ACCT' }).lean();

      expect(await clientDAO.hasLinkedAccount(first as any)).toBe(true);
    });

    it('is false for the linked account itself and for owners without one', async () => {
      await insertAccount('SOLO_ACCT');
      await insertAccount('LINKED_ACCT', new Types.ObjectId());

      const linked = await Client.findOne({ cuid: 'LINKED_ACCT' }).lean();
      expect(await clientDAO.hasLinkedAccount(linked as any)).toBe(false);

      await Client.deleteOne({ cuid: 'LINKED_ACCT' });
      const solo = await Client.findOne({ cuid: 'SOLO_ACCT' }).lean();
      expect(await clientDAO.hasLinkedAccount(solo as any)).toBe(false);
    });
  });

  describe('getClientByCuid', () => {
    it('should find client by cuid', async () => {
      await Client.create({
        accountType: { category: 'individual' },
        cuid: 'FIND_ME',
        displayName: 'Findable Company',
        accountAdmin: testAdminId,
      });

      const client = await clientDAO.getClientByCuid('FIND_ME');

      expect(client).not.toBeNull();
      expect(client?.displayName).toBe('Findable Company');
    });

    it('should return null for non-existent cuid', async () => {
      const client = await clientDAO.getClientByCuid('NON_EXISTENT');

      expect(client).toBeNull();
    });
  });

  describe('updateCompanyInfo', () => {
    it('should update company profile fields', async () => {
      const client = await Client.create({
        accountType: { category: 'individual' },
        cuid: 'UPDATE_ME',
        displayName: 'Old Name',
        accountAdmin: testAdminId,
      });

      const updated = await clientDAO.updateCompanyInfo(client._id.toString(), {
        legalEntityName: 'New Legal Name Inc.',
        tradingName: 'TechCorp',
      });

      expect(updated?.companyProfile?.legalEntityName).toBe('New Legal Name Inc.');
      expect(updated?.companyProfile?.tradingName).toBe('TechCorp');
    });
  });

  describe('updateClientSettings', () => {
    it('should update client settings', async () => {
      const client = await Client.create({
        accountType: { category: 'individual' },
        cuid: 'SETTINGS_TEST',
        displayName: 'Settings Company',
        accountAdmin: testAdminId,
        settings: {
          timeZone: 'America/Toronto',
          lang: 'en',
        },
      });

      const updated = await clientDAO.updateClientSettings(client._id.toString(), {
        timeZone: 'America/Los_Angeles',
        lang: 'fr',
      });

      expect(updated?.settings?.timeZone).toBe('America/Los_Angeles');
      expect(updated?.settings?.lang).toBe('fr');
    });
  });

  describe('updateAccountType', () => {
    it('should update account type information', async () => {
      const client = await Client.create({
        accountType: { category: 'individual' },
        cuid: 'ACCOUNT_TYPE',
        displayName: 'Account Type Test',
        accountAdmin: testAdminId,
      });

      const updated = await clientDAO.updateAccountType(client._id.toString(), {
        category: 'business',
        isEnterpriseAccount: true,
      });

      expect(updated?.accountType?.category).toBe('business');
      expect(updated?.accountType?.isEnterpriseAccount).toBe(true);
    });
  });

  describe('getClientsByAccountAdmin', () => {
    it('should find all clients for account admin', async () => {
      await Client.insertMany([
        {
          accountType: { category: 'individual' },
          cuid: 'CLIENT_1',
          displayName: 'Company One',
          status: 'active',
          accountAdmin: testAdminId,
        },
        {
          accountType: { category: 'individual' },
          cuid: 'CLIENT_2',
          displayName: 'Company Two',
          status: 'active',
          accountAdmin: testAdminId,
        },
      ]);

      const result = await clientDAO.getClientsByAccountAdmin(testAdminId.toString());

      expect(result.items.length).toBe(2);
      expect(result.pagination?.total).toBe(2);
    });
  });

  describe('updateClientStatus', () => {
    it('should update client fields using updateById', async () => {
      const client = await Client.create({
        accountType: { category: 'individual' },
        cuid: 'STATUS_TEST',
        displayName: 'Status Company',
        accountAdmin: testAdminId,
      });

      const updated = await clientDAO.updateById(client._id.toString(), {
        $set: { displayName: 'Updated Company Name' },
      });

      expect(updated?.displayName).toBe('Updated Company Name');
    });
  });
});
