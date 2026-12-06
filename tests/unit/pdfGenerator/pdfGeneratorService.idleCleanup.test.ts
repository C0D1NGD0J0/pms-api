jest.mock('puppeteer', () => ({ launch: jest.fn() }));

import { PdfGeneratorService } from '@services/pdfGenerator/pdfGenerator.service';

describe('PdfGeneratorService idle browser cleanup', () => {
  const IDLE_MS = 60 * 1000;

  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  const makeServiceWithBrowser = () => {
    const service = new PdfGeneratorService() as any;
    const browser = { close: jest.fn().mockResolvedValue(undefined), connected: true };
    service.browser = browser;
    service.lastUsed = new Date(Date.now() - IDLE_MS);
    return { service, browser };
  };

  it('closes an idle browser once nothing is rendering', async () => {
    const { service, browser } = makeServiceWithBrowser();

    service.resetCleanupTimer();
    await jest.advanceTimersByTimeAsync(IDLE_MS);

    expect(browser.close).toHaveBeenCalledTimes(1);
  });

  it('never closes the browser under a render that outlasts the idle timeout', async () => {
    const { service, browser } = makeServiceWithBrowser();
    service.activePagesCount = 1; // a long report is still rendering

    service.resetCleanupTimer();
    await jest.advanceTimersByTimeAsync(IDLE_MS * 3);
    expect(browser.close).not.toHaveBeenCalled();

    // Render finished: the re-armed timer now closes it
    service.activePagesCount = 0;
    await jest.advanceTimersByTimeAsync(IDLE_MS);
    expect(browser.close).toHaveBeenCalledTimes(1);
  });
});
