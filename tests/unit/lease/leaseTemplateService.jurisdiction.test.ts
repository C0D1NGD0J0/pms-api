import { LeaseTemplateService } from '@services/lease/leaseTemplateService';

const TEMPLATE_TYPES = [
  'residential-single-family',
  'residential-apartment',
  'short-term-rental',
  'commercial-office',
  'commercial-retail',
  'generic',
];

const previewData = {
  leaseNumber: 'LEASE-001',
  startDate: '2026-01-01',
  endDate: '2027-01-01',
  leaseType: 'fixed_term',
  rentAmount: 200000,
  securityDeposit: 200000,
  rentDueDay: 1,
  currency: 'CAD',
  acceptedPaymentMethod: 'e-transfer',
};

describe('LeaseTemplateService - provincial lease wording', () => {
  const service = new LeaseTemplateService();

  it.each(TEMPLATE_TYPES)('%s prints the Ontario deposit and payment wording', async (type) => {
    const html = await service.transformAndRender(
      {
        ...previewData,
        jurisdiction: 'Ontario, Canada',
        securityDepositLabel: "Last Month's Rent Deposit",
        securityDepositClause:
          'This deposit will be applied to the rent for the last rental period.',
        paymentMethodNotice: 'The Tenant is not required to pay rent by automatic payments.',
      },
      type
    );

    expect(html).toContain('Rent Deposit');
    expect(html).toContain('applied to the rent for the last rental period');
    expect(html).not.toContain('deductions for damages');
    expect(html).toContain('Payment Choice');
  });

  it.each(TEMPLATE_TYPES)(
    '%s keeps the standard wording without provincial terms',
    async (type) => {
      const html = await service.transformAndRender(previewData, type);

      expect(html).toContain('2.4 Security Deposit');
      expect(html).toContain('deductions for damages');
      expect(html).not.toContain('Payment Choice');
    }
  );
});
