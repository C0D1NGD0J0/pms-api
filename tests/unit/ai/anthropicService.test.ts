const mockCreate = jest.fn();
jest.mock('@anthropic-ai/sdk', () => ({
  __esModule: true,
  default: jest.fn().mockImplementation(() => ({ messages: { create: mockCreate } })),
}));
jest.mock('@shared/languages', () => ({ t: jest.fn((key: string) => key) }));

import { ForbiddenError } from '@shared/customErrors';
import { AICostService } from '@services/ai/aiCost.service';
import { AnthropicService } from '@services/external/anthropic/anthropic.service';

const mockAiCostService = {
  canAnalyze: jest.fn(),
  recordCost: jest.fn(),
} as unknown as jest.Mocked<AICostService>;

const sdkResponse = {
  model: 'claude-haiku-4-5-20251001',
  content: [{ type: 'text', text: '{"ok":true}' }],
  usage: { input_tokens: 1200, output_tokens: 350 },
};

const usage = { cuid: 'client-123', feature: 'maintenanceTriage' };

describe('AnthropicService', () => {
  let service: AnthropicService;

  beforeEach(() => {
    jest.clearAllMocks();
    mockCreate.mockReturnValue(Promise.resolve(sdkResponse));
    service = new AnthropicService({ aiCostService: mockAiCostService });
  });

  it('skips the budget check and cost recording when no usage context is passed', async () => {
    const result = await service.createMessage('system', 'hello');

    expect(mockAiCostService.canAnalyze).not.toHaveBeenCalled();
    expect(mockAiCostService.recordCost).not.toHaveBeenCalled();
    expect(result.content).toBe('{"ok":true}');
    expect(result.costUSD).toBeCloseTo(0.00295, 8);
  });

  it('throws ForbiddenError and never calls the API when the budget is used up', async () => {
    mockAiCostService.canAnalyze.mockReturnValue(
      Promise.resolve({ allowed: false, reason: 'Monthly AI budget exhausted' })
    );

    await expect(service.createMessage('system', 'hello', { usage })).rejects.toBeInstanceOf(
      ForbiddenError
    );
    expect(mockCreate).not.toHaveBeenCalled();
    expect(mockAiCostService.recordCost).not.toHaveBeenCalled();
  });

  it('records the cost under the given feature when within budget', async () => {
    mockAiCostService.canAnalyze.mockReturnValue(Promise.resolve({ allowed: true }));

    const result = await service.createMessage('system', 'hello', { usage });

    expect(mockCreate).toHaveBeenCalledTimes(1);
    expect(mockAiCostService.recordCost).toHaveBeenCalledWith(
      'client-123',
      'maintenanceTriage',
      result.costUSD,
      1200,
      350
    );
  });

  it('applies the budget check to vision calls too', async () => {
    mockAiCostService.canAnalyze.mockReturnValue(Promise.resolve({ allowed: false }));

    await expect(
      service.createVisionMessage('system', [{ type: 'text', text: 'scan' }], {
        usage: { cuid: 'client-123', feature: 'invoiceScanning' },
      })
    ).rejects.toBeInstanceOf(ForbiddenError);
    expect(mockCreate).not.toHaveBeenCalled();
  });

  it('still makes the call when the budget check itself fails', async () => {
    mockAiCostService.canAnalyze.mockReturnValue(Promise.reject(new Error('Redis down')));

    const result = await service.createMessage('system', 'hello', { usage });

    expect(mockCreate).toHaveBeenCalledTimes(1);
    expect(result.content).toBe('{"ok":true}');
  });
});
