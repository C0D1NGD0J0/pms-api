import { readPaystackSavedCard } from '@utils/helpers';
import {
  paystackSubaccountDescription,
  PAYSTACK_REFERENCE_PATTERN,
  toPaystackRefundReference,
  PAYSTACK_REFERENCE_PREFIX,
  createPaystackReference,
  isPaystackReference,
  readSubaccountCuid,
} from '@utils/paystackReference';

describe('paystackReference', () => {
  it('makes references the validation pattern accepts, using only characters Paystack allows', () => {
    const reference = createPaystackReference();

    expect(reference.startsWith(PAYSTACK_REFERENCE_PREFIX)).toBe(true);
    expect(reference).toMatch(PAYSTACK_REFERENCE_PATTERN);
    expect(reference).toMatch(/^[A-Za-z0-9.=-]+$/);
  });

  it('makes a different reference each time', () => {
    expect(createPaystackReference()).not.toBe(createPaystackReference());
  });

  it.each(['psk_0a1b2c3d4e5f6a7b8c9d', 'psk-0A1B2C3D4E5F6A7B8C9D', 'psk-short', 'pi_123'])(
    'rejects %s',
    (reference) => {
      expect(reference).not.toMatch(PAYSTACK_REFERENCE_PATTERN);
    }
  );
});

describe('isPaystackReference', () => {
  it('recognises references made for Paystack', () => {
    expect(isPaystackReference(createPaystackReference())).toBe(true);
  });

  it('treats Stripe ids and missing references as not Paystack', () => {
    expect(isPaystackReference('pi_123')).toBe(false);
    expect(isPaystackReference('cs_test_abc')).toBe(false);
    expect(isPaystackReference('')).toBe(false);
    expect(isPaystackReference(null)).toBe(false);
    expect(isPaystackReference(undefined)).toBe(false);
  });
});

describe('readPaystackSavedCard', () => {
  const card = { authorizationCode: 'AUTH_x', brand: 'visa', last4: '4081' } as any;

  it('reads the card for a landlord from a Mongoose Map or a lean object', () => {
    expect(readPaystackSavedCard(new Map([['ACCT_1', card]]), 'ACCT_1')).toBe(card);
    expect(readPaystackSavedCard({ ACCT_1: card }, 'ACCT_1')).toBe(card);
  });

  it('returns undefined when there is no card for that landlord', () => {
    expect(readPaystackSavedCard({ ACCT_1: card }, 'ACCT_2')).toBeUndefined();
    expect(readPaystackSavedCard(undefined, 'ACCT_1')).toBeUndefined();
  });
});

describe('toPaystackRefundReference', () => {
  it('turns a refund idempotency key into a reference Paystack accepts', () => {
    expect(toPaystackRefundReference('refund:PYT123:150000')).toBe('refund-PYT123-150000');
  });

  it('keeps different refund attempts on different references', () => {
    expect(toPaystackRefundReference('refund:PYT123:50000')).not.toBe(
      toPaystackRefundReference('refund:PYT123:150000')
    );
  });

  it('caps the reference at 64 characters', () => {
    expect(toPaystackRefundReference(`duplicate-refund:${'x'.repeat(80)}`)).toHaveLength(64);
  });

  it.each([undefined, '', 'short'])('gives no reference for %p', (key) => {
    expect(toPaystackRefundReference(key)).toBeUndefined();
  });
});

describe('readSubaccountCuid', () => {
  it('reads the cuid from the JSON string Paystack returns', () => {
    expect(readSubaccountCuid(JSON.stringify({ cuid: 'CUID1' }))).toBe('CUID1');
  });

  it('reads it from an object too', () => {
    expect(readSubaccountCuid({ cuid: 'CUID1' })).toBe('CUID1');
  });

  it.each([null, undefined, 'not json', '{}', JSON.stringify({ cuid: 5 })])(
    'finds no cuid in %p',
    (metadata) => {
      expect(readSubaccountCuid(metadata)).toBeUndefined();
    }
  );

  it('matches the description given to older subaccounts', () => {
    expect(paystackSubaccountDescription('CUID1')).toBe('PropertyDesk client CUID1');
  });
});
