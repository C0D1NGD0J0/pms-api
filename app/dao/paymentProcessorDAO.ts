import Logger from 'bunyan';
import { Model } from 'mongoose';
import { createLogger } from '@utils/index';
import {
  IPaymentProcessorDocument,
  IPaymentProcessorFormData,
  PaymentProcessorProvider,
} from '@interfaces/paymentProcessor.interface';

import { BaseDAO } from './baseDAO';

// Stripe records created before the provider field have none, so Stripe matches "not paystack"
const vendorProviderFilter = (provider: PaymentProcessorProvider) =>
  provider === 'paystack'
    ? { provider: 'paystack' as const }
    : { provider: { $ne: 'paystack' as const } };

export class PaymentProcessorDAO extends BaseDAO<IPaymentProcessorDocument> {
  protected logger: Logger;

  constructor({
    paymentProcessorModel,
  }: {
    paymentProcessorModel: Model<IPaymentProcessorDocument>;
  }) {
    super(paymentProcessorModel);
    this.logger = createLogger('PaymentProcessorDAO');
  }

  /**
   * The account's own processor. Vendor processors also carry the inviting client's cuid, so a
   * plain { cuid } lookup can return a vendor's; records from before ownerType count as the client's.
   */
  async findClientProcessor(cuid: string): Promise<IPaymentProcessorDocument | null> {
    return this.findFirst({ cuid, ownerType: { $ne: 'vendor' }, deletedAt: null });
  }

  /**
   * Find a vendor's payout processor by vuid, for one provider. A vendor has one Stripe account
   * and at most one Paystack bank account, whichever clients they work for. Older records have
   * no provider and count as Stripe.
   */
  async findByVuid(
    vuid: string,
    provider: PaymentProcessorProvider = 'stripe'
  ): Promise<IPaymentProcessorDocument | null> {
    return this.findFirst({ vuid, ownerType: 'vendor', ...vendorProviderFilter(provider) });
  }

  /**
   * Create or update a vendor-owned PaymentProcessor record.
   * Uses $setOnInsert for immutable fields (cuid, client) so that a vendor
   * invited by a second client does not overwrite the origin client reference,
   * and does not trigger a Mongoose immutability error.
   */
  async upsertForVendor(
    data: Partial<IPaymentProcessorFormData>
  ): Promise<IPaymentProcessorDocument | null> {
    const { vuid, cuid, client, ownerType, accountId, provider = 'stripe', ...statusFields } = data;
    return this.upsert(
      {
        $set: { accountId, ...statusFields },
        $setOnInsert: { cuid, client, vuid, ownerType: 'vendor', provider },
      } as any,
      { vuid, ownerType: 'vendor', ...vendorProviderFilter(provider) }
    );
  }
}
