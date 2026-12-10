import { ForbiddenError } from '@shared/customErrors';
import { MeterReadingAIService } from '@services/ai/meterReadingAI.service';

const makeService = (enabled = true) => {
  const anthropicService = { createVisionMessage: jest.fn() };
  const featureFlagService = { isEnabled: jest.fn().mockReturnValue(enabled) };
  const service = new MeterReadingAIService({
    anthropicService: anthropicService as any,
    featureFlagService: featureFlagService as any,
  });
  return { service, anthropicService };
};

const image = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
const context = { unitLabel: 'kWh', previousReading: 1000 };

describe('MeterReadingAIService', () => {
  describe('parseResult', () => {
    const { service } = makeService();

    it('reads a clean JSON reply', () => {
      expect(service.parseResult('{"reading":10423.5,"confidence":0.93}')).toEqual({
        reading: 10423.5,
        confidence: 0.93,
      });
    });

    it('tolerates text around the JSON and keeps short notes', () => {
      expect(
        service.parseResult('Here: {"reading":12,"confidence":0.7,"notes":" last digit hidden "}')
      ).toEqual({ reading: 12, confidence: 0.7, notes: 'last digit hidden' });
    });

    it.each([
      ['not json at all', 'no braces'],
      ['broken json', '{"reading": 12,'],
      ['null reading', '{"reading":null,"confidence":0.9}'],
      ['negative reading', '{"reading":-5,"confidence":0.9}'],
      ['string reading', '{"reading":"123","confidence":0.9}'],
    ])('treats %s as unreadable', (_label, content) => {
      expect(service.parseResult(content)).toMatchObject({ reading: null, confidence: 0 });
    });

    it('clamps confidence to 0–1', () => {
      expect(service.parseResult('{"reading":5,"confidence":7}').confidence).toBe(1);
      expect(service.parseResult('{"reading":5,"confidence":-1}').confidence).toBe(0);
    });
  });

  describe('extractReading', () => {
    it('does nothing when AI meter reading is switched off', async () => {
      const { service, anthropicService } = makeService(false);

      const result = await service.extractReading(image, 'image/jpeg', 'CUID', context);

      expect(result.success).toBe(false);
      expect(anthropicService.createVisionMessage).not.toHaveBeenCalled();
    });

    it('rejects file types that are not photos', async () => {
      const { service, anthropicService } = makeService();

      const result = await service.extractReading(image, 'application/pdf', 'CUID', context);

      expect(result.success).toBe(false);
      expect(anthropicService.createVisionMessage).not.toHaveBeenCalled();
    });

    it('sends the photo with the budget usage context and parses the reading', async () => {
      const { service, anthropicService } = makeService();
      anthropicService.createVisionMessage.mockResolvedValue({
        content: '{"reading":1012,"confidence":0.9}',
      });

      const result = await service.extractReading(image, 'image/jpeg', 'CUID', context);

      expect(result).toEqual({ success: true, data: { reading: 1012, confidence: 0.9 } });
      const [, blocks, options] = anthropicService.createVisionMessage.mock.calls[0];
      expect(blocks[0]).toMatchObject({ type: 'image', source: { media_type: 'image/jpeg' } });
      expect(blocks[1].text).toContain('previous reading was 1000');
      expect(options.usage).toEqual({ cuid: 'CUID', feature: 'meterReading' });
    });

    it('returns a friendly failure when the monthly AI budget is used up', async () => {
      const { service, anthropicService } = makeService();
      anthropicService.createVisionMessage.mockRejectedValue(
        new ForbiddenError({ message: 'AI budget reached' })
      );

      const result = await service.extractReading(image, 'image/png', 'CUID', context);

      expect(result).toEqual({ success: false, data: null, message: 'AI budget reached' });
    });
  });
});
