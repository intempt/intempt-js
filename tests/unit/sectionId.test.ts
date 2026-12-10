import { afterEach, describe, expect, it, vi } from 'vitest';
import { SECTION_ID_ATTR, sectionIdOf } from '../../src/shared/sectionId.ts';
import { HtmlElementDataComponent } from '../../src/intemptJs/component/HtmlEventData.component.ts';
import { AutoTrackerModule } from '../../src/intemptJs/modules/autoTracker/autoTracker.module.ts';
import {
  IntemptDomEventName,
  IntemptEventListenerName,
  IntemptEventName,
} from '../../src/intemptJs/types/constants.types.ts';

function mount(html: string): HTMLElement {
  const host = document.createElement('div');
  host.innerHTML = html;
  document.body.appendChild(host);
  return host;
}

afterEach(() => {
  document.body.innerHTML = '';
  vi.restoreAllMocks();
});

describe('sectionIdOf', () => {
  it('uses the data-section-id attribute the Studio engine writes', () => {
    expect(SECTION_ID_ATTR).toBe('data-section-id');
  });

  it('returns the id of the nearest ancestor section', () => {
    const host = mount(
      '<section data-section-id="sec-outer"><section data-section-id="sec-inner"><button>Go</button></section></section>',
    );
    expect(sectionIdOf(host.querySelector('button'))).toBe('sec-inner');
  });

  it('returns the id when the element is the section root itself', () => {
    const host = mount('<section data-section-id="sec-a"></section>');
    expect(sectionIdOf(host.querySelector('section'))).toBe('sec-a');
  });

  it('walks up from a text node', () => {
    const host = mount('<section data-section-id="sec-a"><p>hi</p></section>');
    expect(sectionIdOf(host.querySelector('p')!.firstChild)).toBe('sec-a');
  });

  it('returns undefined outside any section, for an empty id and for non-nodes', () => {
    const host = mount(
      '<button id="out">x</button><section data-section-id=""><a>y</a></section>',
    );
    expect(sectionIdOf(host.querySelector('#out'))).toBeUndefined();
    expect(sectionIdOf(host.querySelector('a'))).toBeUndefined();
    expect(sectionIdOf(null)).toBeUndefined();
    expect(sectionIdOf(window)).toBeUndefined();
  });
});

describe('autocaptured DOM data carries section_id', () => {
  it('sets section_id for a click inside a section', () => {
    const host = mount(
      '<section data-section-id="sec-hero"><button>Go</button></section>',
    );
    const data = new HtmlElementDataComponent(
      host.querySelector('button')!,
      IntemptDomEventName.CLICK,
    );
    expect(data.section_id).toBe('sec-hero');
  });

  it('sets section_id for a change and a submit inside a section', () => {
    const host = mount(
      '<section data-section-id="sec-form"><form><input name="q" /></form></section>',
    );
    expect(
      new HtmlElementDataComponent(
        host.querySelector('input')!,
        IntemptDomEventName.CHANGE,
      ).section_id,
    ).toBe('sec-form');
    expect(
      new HtmlElementDataComponent(
        host.querySelector('form')!,
        IntemptDomEventName.SUBMIT,
      ).section_id,
    ).toBe('sec-form');
  });

  it('leaves the key out entirely outside a section', () => {
    const host = mount('<button>Go</button>');
    const data = new HtmlElementDataComponent(
      host.querySelector('button')!,
      IntemptDomEventName.CLICK,
    );
    expect('section_id' in data).toBe(false);
    expect(JSON.stringify(data)).not.toContain('section_id');
  });

  it('puts section_id on the Click On payload the tracker emits', () => {
    const tracker = new AutoTrackerModule(
      { shopify: false, magento: false } as any,
      'https://api.example.com',
    );
    vi.spyOn(tracker, 'isUserOptIn').mockReturnValue(true);
    vi.spyOn(tracker, 'getProfileId').mockReturnValue('prof-1');
    vi.spyOn(tracker, 'getSessionId').mockReturnValue('ses-1');
    vi.spyOn(tracker, 'getPageId').mockReturnValue('page-1');
    const host = mount(
      '<section data-section-id="sec-cta"><button>Go</button></section>',
    );
    const seen: any[] = [];
    const listener = (e: Event) => seen.push((e as CustomEvent).detail.event);
    document.addEventListener(IntemptEventListenerName.EVENT, listener);
    document.dispatchEvent(
      new CustomEvent(IntemptEventListenerName.HTML, {
        detail: {
          eventName: IntemptEventName.CLICK_ON,
          domEventName: 'click',
          target: host.querySelector('button'),
        },
      }),
    );
    document.removeEventListener(IntemptEventListenerName.EVENT, listener);
    tracker.dispose();
    expect(seen).toHaveLength(1);
    expect(seen[0].payload[0].data.section_id).toBe('sec-cta');
  });
});

describe('SITE-LOOP-020 click events carry the element oid for the click map', () => {
  it('SITE-LOOP-020 sets oid from the clicked element data-oid', () => {
    const host = mount(
      '<section data-section-id="sec-hero"><button data-oid="oid-btn">Go</button></section>',
    );
    const data = new HtmlElementDataComponent(
      host.querySelector('button')!,
      IntemptDomEventName.CLICK,
    );
    expect(data.oid).toBe('oid-btn');
  });

  it('SITE-LOOP-020 uses the nearest ancestor data-oid for an inner element', () => {
    const host = mount(
      '<a data-oid="oid-link" href="/x"><span>Go</span></a>',
    );
    const data = new HtmlElementDataComponent(
      host.querySelector('span')!,
      IntemptDomEventName.CLICK,
    );
    expect(data.oid).toBe('oid-link');
  });

  it('SITE-LOOP-020 leaves oid off a click with no data-oid and off change and submit', () => {
    const host = mount(
      '<form data-oid="oid-form"><input data-oid="oid-in" name="q" /></form><button>Go</button>',
    );
    const plain = new HtmlElementDataComponent(
      host.querySelector('button')!,
      IntemptDomEventName.CLICK,
    );
    expect('oid' in plain).toBe(false);
    expect(
      'oid' in
        new HtmlElementDataComponent(
          host.querySelector('input')!,
          IntemptDomEventName.CHANGE,
        ),
    ).toBe(false);
    expect(
      'oid' in
        new HtmlElementDataComponent(
          host.querySelector('form')!,
          IntemptDomEventName.SUBMIT,
        ),
    ).toBe(false);
  });

  it('SITE-LOOP-020 puts oid on the Click On payload the tracker emits', () => {
    const tracker = new AutoTrackerModule(
      { shopify: false, magento: false } as any,
      'https://api.example.com',
    );
    vi.spyOn(tracker, 'isUserOptIn').mockReturnValue(true);
    vi.spyOn(tracker, 'getProfileId').mockReturnValue('prof-1');
    vi.spyOn(tracker, 'getSessionId').mockReturnValue('ses-1');
    vi.spyOn(tracker, 'getPageId').mockReturnValue('page-1');
    const host = mount(
      '<section data-section-id="sec-cta"><button data-oid="oid-cta">Go</button></section>',
    );
    const seen: any[] = [];
    const listener = (e: Event) => seen.push((e as CustomEvent).detail.event);
    document.addEventListener(IntemptEventListenerName.EVENT, listener);
    document.dispatchEvent(
      new CustomEvent(IntemptEventListenerName.HTML, {
        detail: {
          eventName: IntemptEventName.CLICK_ON,
          domEventName: 'click',
          target: host.querySelector('button'),
        },
      }),
    );
    document.removeEventListener(IntemptEventListenerName.EVENT, listener);
    tracker.dispose();
    expect(seen[0].payload[0].data.oid).toBe('oid-cta');
    expect(seen[0].payload[0].data.section_id).toBe('sec-cta');
  });
});
