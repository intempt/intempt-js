import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

class MockAutoTracker {
  doNotTrack = false;
  init = vi.fn();
  refresh = vi.fn();
  getProfileId = vi.fn(() => 'profile-1');
  getSessionId = vi.fn(() => 'session-1');
  touchSession = vi.fn();
  publishIds = vi.fn();
  getPageId = vi.fn(() => 'page-1');
}

class MockChoices {
  init = vi.fn(async () => undefined);
}

vi.mock(
  '../../src/intemptJs/modules/autoTracker/autoTracker.module.ts',
  () => ({ AutoTrackerModule: MockAutoTracker }),
);
vi.mock('../../src/intemptJs/modules/choices/choices.module.ts', () => ({
  ChoicesModule: MockChoices,
}));

const { IntemptJs } = await import('../../src/intemptJs/intemptJs.ts');

const CONFIG = {
  organization: 'acme',
  sourceId: 'src-1',
  project: 'proj-1',
  writeKey: 'user.pass',
  shopify: false,
  magento: false,
};

describe('custom events fired from inside a section carry section_id', () => {
  let sdk: InstanceType<typeof IntemptJs>;
  let models: any[];
  const listener = (e: Event) => models.push((e as CustomEvent).detail.event);

  beforeEach(() => {
    models = [];
    document.addEventListener('intempt:event', listener);
    sdk = new IntemptJs({ ...CONFIG });
    document.body.innerHTML =
      '<section data-section-id="sec-pricing"><button id="buy">Buy</button></section><button id="out">Out</button>';
  });

  afterEach(() => {
    document.removeEventListener('intempt:event', listener);
    document.body.innerHTML = '';
  });

  it('adds section_id to track data when the element is passed', () => {
    sdk.track({
      eventTitle: 'Plan picked',
      data: { plan: 'pro' },
      element: document.getElementById('buy')!,
    });
    expect(models.at(-1).payload[0].data).toEqual({
      plan: 'pro',
      section_id: 'sec-pricing',
    });
    expect(JSON.stringify(models.at(-1))).not.toContain('"element"');
  });

  it('reads the element from the DOM event being handled when none is passed', () => {
    const buy = document.getElementById('buy')!;
    buy.addEventListener('click', () =>
      sdk.track({ eventTitle: 'Plan picked', data: { plan: 'pro' } }),
    );
    buy.click();
    expect(models.at(-1).payload[0].data.section_id).toBe('sec-pricing');
  });

  it('keeps a section_id the caller set', () => {
    sdk.track({
      eventTitle: 'Plan picked',
      data: { section_id: 'mine' },
      element: document.getElementById('buy')!,
    });
    expect(models.at(-1).payload[0].data.section_id).toBe('mine');
  });

  it('adds nothing outside a section or with no element', () => {
    sdk.track({
      eventTitle: 'Plan picked',
      data: { plan: 'pro' },
      element: document.getElementById('out')!,
    });
    sdk.track({ eventTitle: 'Plan picked', data: { plan: 'basic' } });
    expect(models[0].payload[0].data).toEqual({ plan: 'pro' });
    expect(models[1].payload[0].data).toEqual({ plan: 'basic' });
  });

  it('adds section_id to record data', () => {
    sdk.record({
      eventTitle: 'Lead',
      userId: 'u-1',
      data: { a: 1 },
      element: document.getElementById('buy')!,
    });
    expect(models.at(-1).payload[0].data).toEqual({
      a: 1,
      section_id: 'sec-pricing',
    });
  });
});
