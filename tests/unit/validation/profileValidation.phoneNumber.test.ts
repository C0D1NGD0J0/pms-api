import { personalInfoSchema } from '@shared/validations/ProfileValidation';

describe('personalInfoSchema — phone number', () => {
  it('leaves the phone number alone when it is not sent', () => {
    const result = personalInfoSchema.safeParse({ firstName: 'Ada' });

    expect(result.success && result.data.phoneNumber).toBeUndefined();
  });

  it('lets a user clear their phone number', () => {
    const result = personalInfoSchema.safeParse({ phoneNumber: '' });

    expect(result.success).toBe(true);
    expect(result.success && result.data.phoneNumber).toBe('');
  });

  it.each(['12345', '(416) 555-1234', '08031234567'])('rejects %s', (phoneNumber) => {
    const result = personalInfoSchema.safeParse({ phoneNumber });

    expect(result.success).toBe(false);
    expect(!result.success && result.error.issues[0].message).toBe(
      'Please provide a valid phone number with its international prefix'
    );
  });

  it('saves a valid number in E.164 format', () => {
    const result = personalInfoSchema.safeParse({ phoneNumber: '+1 (416) 555-1234' });

    expect(result.success && result.data.phoneNumber).toBe('+14165551234');
  });
});
