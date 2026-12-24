import { UserSignupSchema } from '@shared/validations/AuthValidation/schemas';

jest.mock('@models/index', () => ({ User: { findOne: jest.fn() } }));
jest.mock('@di/setup', () => ({
  container: { cradle: { userDAO: { isEmailTaken: jest.fn().mockResolvedValue(false) } } },
}));
jest.mock('@utils/index', () => {
  const { isValidPhoneNumber, toE164PhoneNumber } = jest.requireActual('@utils/helpers');
  return { isValidPhoneNumber, toE164PhoneNumber, isValidLocation: () => true };
});

const businessSignup = {
  firstName: 'Nacho',
  lastName: 'Libre',
  email: 'nacho.libre@example.com',
  password: 'Password1',
  cpassword: 'Password1',
  location: 'Toronto, Ontario, Canada',
  accountType: {
    planId: 'price_1UFI0iQ578Wn96UMdSmRfiOo',
    planName: 'portfolio',
    category: 'business',
    lookUpKey: 'portfolio_monthly_eur',
    isEnterpriseAccount: true,
    billingInterval: 'monthly',
  },
  phoneNumber: '+14165551234',
  displayName: 'Nacho Properties',
  companyProfile: {
    tradingName: 'Nacho Properties Inc',
    legalEntityName: 'Nacho Properties LLC',
    website: '',
    companyEmail: 'info@nachoproperties.com',
    companyPhone: '+14165551235',
    companyAddress: '88 Kensington Avenue, Toronto',
  },
  termsAccepted: true,
  dataProcessingConsent: true,
};

const companyAddressIssue = (
  result: Awaited<ReturnType<typeof UserSignupSchema.safeParseAsync>>
) =>
  result.success
    ? undefined
    : result.error.issues.find((issue) => issue.path.join('.') === 'companyProfile.companyAddress');

describe('UserSignupSchema — company address', () => {
  it('keeps companyAddress so the client can be saved', async () => {
    const result = await UserSignupSchema.safeParseAsync(businessSignup);

    expect(result.success).toBe(true);
    expect(result.success && result.data.companyProfile?.companyAddress).toBe(
      '88 Kensington Avenue, Toronto'
    );
  });

  it('requires companyAddress for business accounts', async () => {
    const { companyAddress: _omit, ...companyProfile } = businessSignup.companyProfile;
    const result = await UserSignupSchema.safeParseAsync({ ...businessSignup, companyProfile });

    expect(companyAddressIssue(result)?.message).toBe(
      'Company address is required for business accounts'
    );
  });

  it('requires it even when isEnterpriseAccount is not sent, since category decides', async () => {
    const { companyAddress: _omit, ...companyProfile } = businessSignup.companyProfile;
    const { isEnterpriseAccount: _flag, ...accountType } = businessSignup.accountType;
    const result = await UserSignupSchema.safeParseAsync({
      ...businessSignup,
      accountType,
      companyProfile,
    });

    expect(companyAddressIssue(result)).toBeDefined();
  });

  it('does not require a company address for individual accounts', async () => {
    const result = await UserSignupSchema.safeParseAsync({
      ...businessSignup,
      accountType: {
        ...businessSignup.accountType,
        category: 'individual',
        isEnterpriseAccount: false,
      },
      companyProfile: undefined,
    });

    expect(companyAddressIssue(result)).toBeUndefined();
  });
});

// validateRequest replaces req.body with the parsed result, so signup only sees declared fields
describe('UserSignupSchema — fields the signup service reads', () => {
  it('keeps displayName and termsAccepted in the parsed body', async () => {
    const result = await UserSignupSchema.safeParseAsync(businessSignup);

    expect(result.success).toBe(true);
    expect(result.success && result.data.displayName).toBe('Nacho Properties');
    expect(result.success && result.data.termsAccepted).toBe(true);
  });

  it('rejects a signup without a display name', async () => {
    const { displayName: _omit, ...signup } = businessSignup;
    const result = await UserSignupSchema.safeParseAsync(signup);

    expect(result.success).toBe(false);
    expect(
      !result.success && result.error.issues.some((issue) => issue.path[0] === 'displayName')
    ).toBe(true);
  });

  it('rejects a signup that has not accepted the terms', async () => {
    const result = await UserSignupSchema.safeParseAsync({
      ...businessSignup,
      termsAccepted: false,
    });

    expect(result.success).toBe(false);
    expect(
      !result.success && result.error.issues.some((issue) => issue.path[0] === 'termsAccepted')
    ).toBe(true);
  });
});

describe('UserSignupSchema — phone number', () => {
  const phoneNumberIssue = (result: Awaited<ReturnType<typeof UserSignupSchema.safeParseAsync>>) =>
    result.success
      ? undefined
      : result.error.issues.find((issue) => issue.path[0] === 'phoneNumber');

  it.each([
    ['left out', undefined],
    ['blank', ''],
  ])('is optional when %s', async (_label, phoneNumber) => {
    const result = await UserSignupSchema.safeParseAsync({ ...businessSignup, phoneNumber });

    expect(phoneNumberIssue(result)).toBeUndefined();
  });

  it.each(['12345', 'not a phone', '08031234567'])('rejects %s', async (phoneNumber) => {
    const result = await UserSignupSchema.safeParseAsync({ ...businessSignup, phoneNumber });

    expect(phoneNumberIssue(result)?.message).toBe(
      'Please provide a valid phone number with its international prefix'
    );
  });

  it('rejects a phone number longer than 20 characters', async () => {
    const result = await UserSignupSchema.safeParseAsync({
      ...businessSignup,
      phoneNumber: '+1 416 555 1234 5678 99',
    });

    expect(phoneNumberIssue(result)).toBeDefined();
  });

  it('accepts a number that starts with its country code but no +', async () => {
    const result = await UserSignupSchema.safeParseAsync({
      ...businessSignup,
      phoneNumber: '14165551234',
    });

    expect(result.success && result.data.phoneNumber).toBe('+14165551234');
  });

  it('saves a valid number in E.164 format', async () => {
    const result = await UserSignupSchema.safeParseAsync({
      ...businessSignup,
      phoneNumber: ' +234 803 123 4567 ',
    });

    expect(result.success && result.data.phoneNumber).toBe('+2348031234567');
  });
});
