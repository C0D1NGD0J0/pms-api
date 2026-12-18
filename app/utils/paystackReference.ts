import crypto from 'crypto';

/**
 * References the app creates for Paystack charges. Anything without this prefix is Stripe.
 * Paystack only allows letters, digits, '-', '.' and '=' in references.
 */
export const PAYSTACK_REFERENCE_PREFIX = 'psk-';

/** True for a payment or checkout reference made for Paystack. */
export const isPaystackReference = (reference?: string | null): boolean =>
  !!reference?.startsWith(PAYSTACK_REFERENCE_PREFIX);

const REFERENCE_RANDOM_BYTES = 10; // 20 hex characters

/** Matches exactly the references createPaystackReference makes (used to validate input). */
export const PAYSTACK_REFERENCE_PATTERN = new RegExp(
  `^${PAYSTACK_REFERENCE_PREFIX}[a-f0-9]{${REFERENCE_RANDOM_BYTES * 2}}$`
);

export const createPaystackReference = (): string =>
  `${PAYSTACK_REFERENCE_PREFIX}${crypto.randomBytes(REFERENCE_RANDOM_BYTES).toString('hex')}`;

/** Paystack refund references allow 8–64 letters, digits, '_' and '-'. */
const REFUND_REFERENCE_PATTERN = /^[A-Za-z0-9_-]{8,64}$/;

/**
 * A refund idempotency key (e.g. `refund:<pytuid>:<total>`) as a Paystack refund reference, or
 * undefined when there is no key or it can't be made valid.
 */
export const toPaystackRefundReference = (idempotencyKey?: string): string | undefined => {
  if (!idempotencyKey) return undefined;
  // Any other character (e.g. ':') becomes '-', so keys differing only in ':' vs '-' share a
  // reference. Ours are built as `refund:<pytuid>:<total>`, so that can't happen in practice.
  const reference = idempotencyKey.replace(/[^A-Za-z0-9_-]/g, '-').slice(0, 64);
  return REFUND_REFERENCE_PATTERN.test(reference) ? reference : undefined;
};

/** Older subaccounts carry only this description; newer ones also store { cuid } as metadata. */
export const paystackSubaccountDescription = (cuid: string): string =>
  `PropertyDesk client ${cuid}`;

/** The cuid in a subaccount's metadata, which Paystack returns as the JSON string we sent. */
export const readSubaccountCuid = (metadata: unknown): string | undefined => {
  let value = metadata;
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      return undefined;
    }
  }
  const cuid = (value as { cuid?: unknown } | null)?.cuid;
  return typeof cuid === 'string' ? cuid : undefined;
};
