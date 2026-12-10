import Logger from 'bunyan';
import { t } from '@shared/languages';
import Anthropic from '@anthropic-ai/sdk';
import { envVariables } from '@shared/config';
import { ForbiddenError } from '@shared/customErrors';
import { AICostService } from '@services/ai/aiCost.service';
import { estimateAICostUSD, createLogger, containsPII, redactPII } from '@utils/index';

export interface AnthropicMessageResult {
  outputTokens: number;
  inputTokens: number;
  content: string;
  costUSD: number;
  model: string;
}

export interface AnthropicMessageOptions {
  usage?: AIUsageContext;
  temperature?: number;
  maxTokens?: number;
  model?: string;
}

export type AnthropicContentBlock = Anthropic.Messages.ContentBlockParam;

/** When passed, the call is checked against the client's monthly AI budget and its cost recorded. */
export interface AIUsageContext {
  feature: string;
  cuid: string;
}

export class AnthropicService {
  private readonly log: Logger;
  private readonly client: Anthropic;
  private readonly defaultModel: string;
  private readonly defaultMaxTokens: number;
  private readonly aiCostService: AICostService;

  constructor({ aiCostService }: { aiCostService: AICostService }) {
    this.log = createLogger('AnthropicService');
    this.aiCostService = aiCostService;

    if (!envVariables.ANTHROPIC.API_KEY) {
      this.log.warn('ANTHROPIC_API_KEY is not set — AI features will be unavailable');
    }

    this.client = new Anthropic({
      apiKey: envVariables.ANTHROPIC.API_KEY || 'missing',
    });
    this.defaultModel = envVariables.ANTHROPIC.MODEL;
    this.defaultMaxTokens = envVariables.ANTHROPIC.MAX_TOKENS;
  }

  async createMessage(
    systemPrompt: string,
    userContent: string,
    opts?: AnthropicMessageOptions
  ): Promise<AnthropicMessageResult> {
    // Safety net: redact PII from all input regardless of what the caller sent
    const safeSystem = redactPII(systemPrompt);
    const safeUser = redactPII(userContent);

    if (containsPII(userContent)) {
      this.log.warn('PII patterns detected in AI input — redacted before sending');
    }

    await this.ensureWithinBudget(opts?.usage);

    const model = opts?.model ?? this.defaultModel;
    const maxTokens = opts?.maxTokens ?? this.defaultMaxTokens;

    const response = await this.client.messages.create({
      model,
      max_tokens: maxTokens,
      temperature: opts?.temperature ?? 0.3,
      system: safeSystem,
      messages: [{ role: 'user', content: safeUser }],
    });

    return this.buildResult(response, opts?.usage);
  }

  /**
   * Send a vision/document message (image or PDF content blocks) to Claude.
   *
   * WARNING: Binary content (images, PDFs) cannot be text-redacted before transmission.
   * Only call this method with explicit user consent and after verifying your data-processing
   * obligations (DPA, GDPR, etc.). The caller is responsible for ensuring the document
   * does not contain PII that must not leave the application boundary.
   *
   * The system prompt is still redacted before sending.
   */
  async createVisionMessage(
    systemPrompt: string,
    contentBlocks: AnthropicContentBlock[],
    opts?: AnthropicMessageOptions
  ): Promise<AnthropicMessageResult> {
    const safeSystem = redactPII(systemPrompt);

    if (containsPII(systemPrompt)) {
      this.log.warn('PII patterns detected in AI vision system prompt — redacted before sending');
    }

    // Binary content blocks (images/PDFs) are transmitted as-is to Anthropic.
    // Callers must ensure this is permissible under the applicable data-handling policy.
    this.log.warn(
      { contentBlockCount: contentBlocks.length },
      'Sending binary content to Anthropic vision API — caller asserts consent and data-handling compliance'
    );

    await this.ensureWithinBudget(opts?.usage);

    const model = opts?.model ?? this.defaultModel;
    const maxTokens = opts?.maxTokens ?? this.defaultMaxTokens;

    const response = await this.client.messages.create({
      model,
      max_tokens: maxTokens,
      temperature: opts?.temperature ?? 0.1,
      system: safeSystem,
      messages: [{ role: 'user', content: contentBlocks as any }],
    });

    return this.buildResult(response, opts?.usage);
  }

  private async ensureWithinBudget(usage?: AIUsageContext): Promise<void> {
    if (!usage) return;

    let allowed = true;
    try {
      ({ allowed } = await this.aiCostService.canAnalyze(usage.cuid));
    } catch (error) {
      // A budget-tracking outage must not take the AI features down with it
      this.log.error({ error, cuid: usage.cuid }, 'AI budget check failed — allowing the call');
    }

    if (!allowed) {
      this.log.warn(
        { cuid: usage.cuid, feature: usage.feature },
        'AI call blocked — budget used up'
      );
      throw new ForbiddenError({ message: t('common.errors.aiBudgetExceeded') });
    }
  }

  private buildResult(
    response: Anthropic.Messages.Message,
    usage?: AIUsageContext
  ): AnthropicMessageResult {
    const textBlock = response.content.find((b) => b.type === 'text');
    const inputTokens = response.usage.input_tokens;
    const outputTokens = response.usage.output_tokens;
    const costUSD = estimateAICostUSD(response.model, inputTokens, outputTokens);

    if (usage) {
      // fire-and-forget — recordCost has its own try/catch
      this.aiCostService.recordCost(usage.cuid, usage.feature, costUSD, inputTokens, outputTokens);
    }

    return {
      content: textBlock?.type === 'text' ? textBlock.text : '',
      model: response.model,
      outputTokens,
      inputTokens,
      costUSD,
    };
  }
}
