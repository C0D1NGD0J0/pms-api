import {
  PasskeyDiscoverableVerifySchema,
  SwitchClientAccountSchema,
  SetupPaymentIntentSchema,
  completeOnboardingSchema,
  AccountActivationSchema,
  AddLinkedAccountSchema,
  EmailChangeTokenSchema,
  ResendActivationSchema,
  PasskeyRegVerifySchema,
  ForgotPasswordSchema,
  ChangePasswordSchema,
  ResetPasswordSchema,
  PasskeyDeleteSchema,
  ConsentBodySchema,
  UserSignupSchema,
  FeedbackSchema,
  LoginSchema,
} from './schemas';

export class AuthValidations {
  static activationToken = AccountActivationSchema;
  static emailChangeToken = EmailChangeTokenSchema;
  static consentBody = ConsentBodySchema;
  static resendActivation = ResendActivationSchema;
  static switchClientAccount = SwitchClientAccountSchema;
  static addLinkedAccount = AddLinkedAccountSchema;
  static setupPaymentIntent = SetupPaymentIntentSchema;
  static emailValidation = ForgotPasswordSchema;
  static resetPassword = ResetPasswordSchema;
  static changePassword = ChangePasswordSchema;
  static signup = UserSignupSchema;
  static login = LoginSchema;
  static passkeyRegVerify = PasskeyRegVerifySchema;
  static passkeyDiscoverableVerify = PasskeyDiscoverableVerifySchema;
  static passkeyDelete = PasskeyDeleteSchema;
  static completeOnboarding = completeOnboardingSchema;
  static feedback = FeedbackSchema;
}

export { completeOnboardingSchema };
