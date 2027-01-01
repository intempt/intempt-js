import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createPiiScrubber,
  DEFAULT_REDACTION,
  DEFAULT_REDACT_KEYS,
  passesLuhn,
} from '../../src/shared/privacy/piiScrubber.ts';
import { IdentifyModel } from '../../src/intemptJs/models/identify.model.ts';
import { GroupModel } from '../../src/intemptJs/models/group.model.ts';

const scrub = createPiiScrubber({ enabled: true });

describe('opt-in safety — the most important property in this file', () => {
  it('is the identity function when no options are given', () => {
    // Redaction rewrites data irreversibly *before* it leaves the browser. There is
    // no server-side undo, so a customer who upgrades the SDK and finds their
    // `email` field replaced has lost that data permanently. It can never default on.
    const payload = {
      email: 'someone@example.com',
      note: 'call +1 415 555 2671',
    };

    expect(createPiiScrubber()({ ...payload })).toEqual(payload);
  });

  it.each([[undefined], [false], [null], ['true'], [1]])(
    'stays off for enabled = %o — only the boolean true turns it on',
    (enabled) => {
      const payload = { email: 'someone@example.com' };
      expect(createPiiScrubber({ enabled: enabled as never })(payload)).toEqual(
        payload,
      );
    },
  );

  it('returns the identical object reference when disabled, not a copy', () => {
    // Proof that the disabled path does no traversal at all, so the default
    // configuration pays nothing for this module beyond one closure call.
    const payload = { email: 'someone@example.com' };
    expect(createPiiScrubber({ enabled: false })(payload)).toBe(payload);
  });
});

describe('key-based redaction', () => {
  it('redacts a value by field name', () => {
    expect(scrub({ email: 'someone@example.com' })).toEqual({
      email: DEFAULT_REDACTION,
    });
  });

  it('matches field names case-insensitively', () => {
    expect(scrub({ EmailAddress: 'a@b.com', PHONE: '4155552671' })).toEqual({
      EmailAddress: DEFAULT_REDACTION,
      PHONE: DEFAULT_REDACTION,
    });
  });

  it.each([
    'password',
    'ssn',
    'cardNumber',
    'cvv',
    'apiKey',
    'authorization',
    'dob',
  ])('redacts the sensitive field name %s', (key) => {
    expect(scrub({ [key]: 'sensitive' })).toEqual({ [key]: DEFAULT_REDACTION });
  });

  it("leaves the SDK's own identifiers alone, always", () => {
    // Redacting `profileId` would not protect the visitor — it would orphan the
    // event so ingest cannot attach it to anyone.
    const ids = {
      profileId: 'prof_123',
      sessionId: 'ses_456',
      pageId: 'pag_789',
      sourceId: 'src_1',
      eventId: 'ev_1',
      name: 'Page View',
      type: 'track',
      timestamp: 1754870000000,
    };

    expect(scrub(ids)).toEqual(ids);
  });

  it('exempts identifiers even when the customer names them as sensitive', () => {
    expect(
      createPiiScrubber({ enabled: true, additionalRedactKeys: ['profileId'] })(
        {
          profileId: 'prof_123',
        },
      ),
    ).toEqual({ profileId: 'prof_123' });
  });

  it('descends into a nested object under a sensitive key instead of collapsing it', () => {
    // Collapsing `{ email: {...} }` to a string would change the field's type on the
    // wire — a payload-shape change dressed up as redaction.
    expect(scrub({ email: { primary: 'a@b.com', verified: true } })).toEqual({
      email: { primary: DEFAULT_REDACTION, verified: true },
    });
  });

  it('leaves an undefined sensitive field undefined rather than inventing a value', () => {
    expect(scrub({ email: undefined })).toEqual({ email: undefined });
  });

  it('honours a custom redaction string', () => {
    expect(
      createPiiScrubber({ enabled: true, redaction: '***' })({
        email: 'a@b.com',
      }),
    ).toEqual({
      email: '***',
    });
  });

  it('lets redactKeys replace the defaults entirely', () => {
    const custom = createPiiScrubber({
      enabled: true,
      redactKeys: ['nickname'],
      patterns: [],
    });

    expect(custom({ nickname: 'ace', password: 'hunter2' })).toEqual({
      nickname: DEFAULT_REDACTION,
      password: 'hunter2',
    });
  });

  it('lets exemptKeys protect a field the defaults would redact', () => {
    expect(
      createPiiScrubber({ enabled: true, exemptKeys: ['token'] })({
        token: 'keep-me',
      }),
    ).toEqual({ token: 'keep-me' });
  });
});

describe('pattern-based redaction — email', () => {
  it('redacts an address embedded in free text', () => {
    expect(
      scrub({ note: 'write to sam.o-brien+tag@mail.example.co.uk today' }),
    ).toEqual({
      note: `write to ${DEFAULT_REDACTION} today`,
    });
  });

  it('redacts every address in one string, not only the first', () => {
    // A `/g` regex reused across calls resumes from `lastIndex` unless reset. The
    // guard suites documented this exact bug once already.
    expect(scrub({ note: 'a@b.com and c@d.org' })).toEqual({
      note: `${DEFAULT_REDACTION} and ${DEFAULT_REDACTION}`,
    });
  });

  it('stays correct across repeated calls with the same scrubber', () => {
    // The regression the point above guards against, stated as a sequence.
    expect(scrub({ note: 'a@b.com' })).toEqual({ note: DEFAULT_REDACTION });
    expect(scrub({ note: 'a@b.com' })).toEqual({ note: DEFAULT_REDACTION });
    expect(scrub({ note: 'a@b.com' })).toEqual({ note: DEFAULT_REDACTION });
  });

  it.each(['not-an-email', 'a@b', '@example.com', 'user@', 'plain text'])(
    'leaves %o alone',
    (value) => {
      expect(scrub({ note: value })).toEqual({ note: value });
    },
  );
});

describe('pattern-based redaction — credit cards', () => {
  it.each([
    ['4111111111111111', 'Visa test number'],
    ['4111 1111 1111 1111', 'space-separated'],
    ['4111-1111-1111-1111', 'hyphen-separated'],
    ['5500005555555559', 'Mastercard test number'],
    ['378282246310005', 'Amex test number, 15 digits'],
  ])('redacts %s (%s)', (card) => {
    expect(scrub({ note: card })).toEqual({ note: DEFAULT_REDACTION });
  });

  it('redacts a card inside surrounding text without eating the text', () => {
    expect(scrub({ note: 'paid with 4111111111111111 ok' })).toEqual({
      note: `paid with ${DEFAULT_REDACTION} ok`,
    });
  });

  it('leaves a long digit run that fails Luhn alone', () => {
    // THE load-bearing assertion of this file. Order ids, microsecond timestamps
    // and concatenated identifiers all look like cards. Without the checksum this
    // rule would destroy legitimate analytics data to catch a card that was never
    // there — do not "simplify" the rule by dropping `verify`.
    expect(scrub({ orderId: '1234567890123456' })).toEqual({
      orderId: '1234567890123456',
    });
    expect(scrub({ note: 'ref 9999999999999999' })).toEqual({
      note: 'ref 9999999999999999',
    });
  });

  it('does not slice a card-shaped window out of a longer identifier', () => {
    const longer = 'id41111111111111119';
    expect(scrub({ note: longer })).toEqual({ note: longer });
  });

  it('rejects digit runs outside the 13–19 length window', () => {
    expect(passesLuhn('4111111111111')).toBe(false); // 13 digits, fails checksum
    expect(passesLuhn('411111111111')).toBe(false); // 12 digits — too short
    expect(passesLuhn('41111111111111111111')).toBe(false); // 20 digits — too long
  });

  it('accepts separators in the Luhn input', () => {
    expect(passesLuhn('4111 1111 1111 1111')).toBe(true);
    expect(passesLuhn('4111-1111-1111-1111')).toBe(true);
  });
});

describe('pattern-based redaction — phone numbers', () => {
  it.each([
    '+1 415 555 2671',
    '+14155552671',
    '+44 20 7183 8750',
    '(415) 555-2671',
    '415-555-2671',
    '415.555.2671',
  ])('redacts %s', (phone) => {
    expect(scrub({ note: phone })).toEqual({ note: DEFAULT_REDACTION });
  });

  it('leaves a bare 7-to-11 digit run alone', () => {
    // That shape collides with order numbers, zip+4 and epoch seconds. Redacting
    // those is a bigger loss than missing an unformatted phone number — a
    // deliberate recall/precision trade, recorded here so it is not "fixed" blind.
    expect(scrub({ orderNumber: '4155552671' })).toEqual({
      orderNumber: '4155552671',
    });
    expect(scrub({ note: 'order 12345678' })).toEqual({
      note: 'order 12345678',
    });
  });

  it('leaves a short number and a year alone', () => {
    expect(scrub({ note: 'in 2026 we had 42 signups' })).toEqual({
      note: 'in 2026 we had 42 signups',
    });
  });
});

describe('traversal', () => {
  it('walks nested objects and arrays', () => {
    expect(
      scrub({
        user: { contact: 'a@b.com' },
        events: [{ note: 'c@d.com' }, 'e@f.com'],
      }),
    ).toEqual({
      user: { contact: DEFAULT_REDACTION },
      events: [{ note: DEFAULT_REDACTION }, DEFAULT_REDACTION],
    });
  });

  it('leaves non-string scalars structurally intact', () => {
    const payload = { n: 42, b: false, z: null, u: undefined };
    expect(scrub(payload)).toEqual(payload);
  });

  it('does not rebuild a Date, which would change its type on the wire', () => {
    const date = new Date('2026-08-11T00:00:00Z');
    expect(scrub({ at: date }).at).toBe(date);
  });

  it('does not mutate the payload it was given', () => {
    // The queue may hold a reference to the original event object; mutating it in
    // place would redact data the caller still owns.
    const payload = { email: 'a@b.com', nested: { note: 'c@d.com' } };
    scrub(payload);

    expect(payload.email).toBe('a@b.com');
    expect(payload.nested.note).toBe('c@d.com');
  });

  it('handles a cyclic payload without hanging, via the depth cap', () => {
    const cyclic: Record<string, unknown> = { email: 'a@b.com' };
    cyclic.self = cyclic;

    expect(() => scrub(cyclic)).not.toThrow();
  });

  it('accepts a bare string or array as the whole payload', () => {
    expect(scrub('a@b.com')).toBe(DEFAULT_REDACTION);
    expect(scrub(['a@b.com'])).toEqual([DEFAULT_REDACTION]);
  });
});

describe('failure posture', () => {
  it('sends the payload unmodified rather than dropping it when a rule throws', () => {
    // A scrubber that throws on the send path does not leak data — it loses every
    // event behind it. "Possibly unredacted" beats "certainly dropped", because the
    // customer enabled this as a defence-in-depth layer, not their only one.
    const onFailure = vi.fn();
    const payload = { note: 'a@b.com' };

    const exploding = createPiiScrubber({
      enabled: true,
      patterns: [
        {
          name: 'boom',
          pattern: /x/g,
          verify: () => {
            throw new Error('bad rule');
          },
        },
      ],
      onFailure,
    });

    expect(exploding({ note: 'x' })).toEqual({ note: 'x' });
    expect(onFailure).toHaveBeenCalled();
    expect(exploding(payload)).toEqual(payload);
  });

  it('adds custom patterns on top of the defaults', () => {
    const withExtra = createPiiScrubber({
      enabled: true,
      additionalPatterns: [{ name: 'employee-id', pattern: /EMP-\d{5}/g }],
    });

    expect(withExtra({ note: 'EMP-12345 wrote to a@b.com' })).toEqual({
      note: `${DEFAULT_REDACTION} wrote to ${DEFAULT_REDACTION}`,
    });
  });
});

const ALWAYS_EXEMPT_KEYS = [
  'profileid',
  'sessionid',
  'pageid',
  'sourceid',
  'eventid',
  'type',
  'name',
  'action',
  'source',
  'timestamp',
  'validuntil',
];

describe('default tables — every entry is load-bearing', () => {
  beforeEach(() => vi.resetModules());

  async function load() {
    return await import('../../src/shared/privacy/piiScrubber.ts');
  }

  it('ships the documented redaction marker', async () => {
    const { DEFAULT_REDACTION: marker } = await load();
    expect(marker).toBe('[REDACTED]');
  });

  it.each(DEFAULT_REDACT_KEYS)('redacts the default key %s', async (key) => {
    const { createPiiScrubber: make, DEFAULT_REDACTION: marker } = await load();
    expect(make({ enabled: true })({ [key]: 'sensitive' })).toEqual({
      [key]: marker,
    });
  });

  it.each(ALWAYS_EXEMPT_KEYS)(
    'keeps structural key %s exempt even when named as sensitive',
    async (key) => {
      const { createPiiScrubber: make } = await load();
      const s = make({ enabled: true, redactKeys: [key] });
      expect(s({ [key]: 'opaque' })).toEqual({ [key]: 'opaque' });
    },
  );

  it('ships the documented pattern names in order', async () => {
    const { DEFAULT_PII_PATTERNS: patterns } = await load();
    expect(patterns.map((p) => p.name)).toEqual([
      'email',
      'credit-card',
      'phone',
    ]);
  });
});

describe('default patterns — dynamic load lets each case kill its table entry', () => {
  beforeEach(() => vi.resetModules());

  it.each([
    'a@b.co',
    'first.last+tag@sub.example.co.uk',
    'x_y%z@a-b.example.io',
  ])('redacts the email %s', async (note) => {
    const { createPiiScrubber: make, DEFAULT_REDACTION: marker } =
      await import('../../src/shared/privacy/piiScrubber.ts');
    expect(make({ enabled: true })({ note })).toEqual({ note: marker });
  });

  it('redacts an email embedded in text without eating the text', async () => {
    const { createPiiScrubber: make, DEFAULT_REDACTION: marker } =
      await import('../../src/shared/privacy/piiScrubber.ts');
    expect(make({ enabled: true })({ note: 'mail me at a@b.co now' })).toEqual({
      note: `mail me at ${marker} now`,
    });
  });

  it.each([
    '4111111111111111',
    '4111 1111 1111 1111',
    '4111-1111-1111-1111',
    '5500005555555559',
    '378282246310005',
    '3074185296300',
    '3074185296307418528',
  ])('redacts the card %s', async (note) => {
    const { createPiiScrubber: make, DEFAULT_REDACTION: marker } =
      await import('../../src/shared/privacy/piiScrubber.ts');
    expect(make({ enabled: true })({ note })).toEqual({ note: marker });
  });

  it.each([
    '+1 415 555 2671',
    '+14155552671',
    '+44 20 7183 8750',
    '(415) 555-2671',
    '415-555-2671',
    '415.555.2671',
  ])('redacts the phone %s', async (note) => {
    const { createPiiScrubber: make, DEFAULT_REDACTION: marker } =
      await import('../../src/shared/privacy/piiScrubber.ts');
    expect(make({ enabled: true })({ note })).toEqual({ note: marker });
  });
});

describe('Luhn boundaries', () => {
  it.each([
    ['307418529631', false], // 12 digits, valid checksum — too short
    ['3074185296300', true], // 13 digits — the lower bound
    ['30741852963076', true], // 14 digits
    ['3074185296307418528', true], // 19 digits — the upper bound
    ['30741852963074185290', false], // 20 digits, valid checksum — too long
    ['30741852963077', false], // in range, bad checksum
  ])('passesLuhn(%s) is %s', (digits, expected) => {
    expect(passesLuhn(digits)).toBe(expected);
  });
});

describe('pattern capture edge cases', () => {
  it('leaves a match whose captured group is absent', () => {
    const s = createPiiScrubber({
      enabled: true,
      patterns: [{ name: 'optional', pattern: /(x)?foo/g, sensitiveGroup: 1 }],
    });

    expect(s({ note: 'foo' })).toEqual({ note: 'foo' });
  });

  it('leaves a match whose captured group is empty', () => {
    const s = createPiiScrubber({
      enabled: true,
      patterns: [{ name: 'empty', pattern: /(x*)/g, sensitiveGroup: 1 }],
    });

    expect(s({ note: 'foo' })).toEqual({ note: 'foo' });
  });

  it('redacts only when verify accepts the group', () => {
    const seen: string[] = [];
    const s = createPiiScrubber({
      enabled: true,
      patterns: [
        {
          name: 'checked',
          pattern: /(\d{4})/g,
          sensitiveGroup: 1,
          verify: (value) => {
            seen.push(value);
            return value === '1234';
          },
        },
      ],
    });

    expect(s({ note: '1234 5678' })).toEqual({
      note: `${DEFAULT_REDACTION} 5678`,
    });
    expect(seen).toEqual(['1234', '5678']);
  });
});

describe('depth cap boundary', () => {
  it('redacts a sensitive key at exactly MAX_DEPTH', () => {
    let payload: Record<string, unknown> = { email: 'a@b.com' };
    for (let i = 0; i < 12; i++) payload = { nested: payload };

    expect(scrub(payload)).toEqual({
      nested: {
        nested: {
          nested: {
            nested: {
              nested: {
                nested: {
                  nested: {
                    nested: {
                      nested: {
                        nested: {
                          nested: { nested: { email: DEFAULT_REDACTION } },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
    });
  });

  it('leaves a sensitive key past MAX_DEPTH unscrubbed', () => {
    let payload: Record<string, unknown> = { email: 'a@b.com' };
    for (let i = 0; i < 13; i++) payload = { nested: payload };

    const result = JSON.stringify(scrub(payload));
    expect(result).toContain('a@b.com');
  });
});

describe('prototype-pollution keys', () => {
  it.each(['__proto__', 'constructor', 'prototype'])(
    'drops an own "%s" key instead of copying it onto the output',
    (key) => {
      const payload = JSON.parse(
        `{"${key}": {"polluted": "yes"}, "note": "kept"}`,
      ) as Record<string, unknown>;

      const result = scrub(payload) as Record<string, unknown>;

      expect(Object.prototype.hasOwnProperty.call(result, key)).toBe(false);
      expect(Object.getPrototypeOf(result)).toBe(Object.prototype);
      expect(({} as Record<string, unknown>).polluted).toBeUndefined();
      expect(result.note).toBe('kept');
    },
  );

  it('drops the keys at depth too', () => {
    const payload = JSON.parse('{"a": {"b": {"__proto__": {"x": 1}, "c": 1}}}');

    const result = scrub(payload) as { a: { b: Record<string, unknown> } };

    expect(Object.getPrototypeOf(result.a.b)).toBe(Object.prototype);
    expect((result.a.b as { x?: number }).x).toBeUndefined();
    expect(result.a.b.c).toBe(1);
  });
});

describe('user and account ids that are email addresses (INT-10829)', () => {
  const ids = { profileId: 'p', sessionId: 's', pageId: 'g' };

  it.each(['a@example.com', 'b@example.com'])(
    'identify() keeps userId %s and masks the other fields',
    (userId) => {
      const sent = scrub(
        new IdentifyModel({
          ...ids,
          userId,
          userAttributes: { email: userId },
          data: { userId, note: `mail ${userId}` },
        }),
      );

      expect(sent.payload[0]).toMatchObject({
        userId,
        userAttributes: {},
        data: {
          userId: DEFAULT_REDACTION,
          note: `mail ${DEFAULT_REDACTION}`,
        },
      });
    },
  );

  it('group() keeps accountId and masks the account attributes', () => {
    const sent = scrub(
      new GroupModel({
        ...ids,
        accountId: 'acct@example.com',
        accountAttributes: { billing: 'acct@example.com' },
      }),
    );

    expect(sent.payload[0]).toMatchObject({
      accountId: 'acct@example.com',
      accountAttributes: { billing: DEFAULT_REDACTION },
    });
  });
});

describe('a masked email or phone attribute is left out (INT-10829)', () => {
  const ids = { profileId: 'p', sessionId: 's', pageId: 'g', userId: 'u1' };

  const sentAttributes = (
    scrubber: ReturnType<typeof createPiiScrubber>,
    userAttributes: Record<string, unknown>,
  ) =>
    scrubber(new IdentifyModel({ ...ids, userAttributes })).payload[0]!
      .userAttributes;

  it('leaves out email and phone, by name or by pattern', () => {
    expect(
      sentAttributes(scrub, {
        email: 'a@example.com',
        phone: '4155552671',
        phonenumber: '4155552671',
        phoneNumber: '4155552671',
        phone_number: '+1 415 555 2671',
        password: 'x',
        plan: 'pro',
      }),
    ).toStrictEqual({ password: DEFAULT_REDACTION, plan: 'pro' });
  });

  it('leaves them out with a custom redaction text too', () => {
    const custom = createPiiScrubber({ enabled: true, redaction: '***' });

    expect(sentAttributes(custom, { email: 'a@example.com' })).toStrictEqual(
      {},
    );
  });

  it('keeps a phone_number that no rule masks', () => {
    expect(sentAttributes(scrub, { phone_number: '12' })).toStrictEqual({
      phone_number: '12',
    });
  });
});

describe('INT-10829: search text and the other free-text gaps', () => {
  it.each([
    ['jane%40x.com', '[REDACTED]'],
    ['?q=hello%20jane%40x.com&page=2', '?q=[REDACTED]&page=2'],
    [
      '?next=https%3A%2F%2Fa.test%2F%3Femail%3Djane%40x.com%26ref%3Dmail',
      '?next=[REDACTED]%26ref%3Dmail',
    ],
    ['img/logo%402x.png', 'img/[REDACTED]'],
  ])('masks a %%40 address in %s', (value, sent) => {
    expect(scrub({ note: value })).toEqual({ note: sent });
  });

  it('masks name, source, type and action inside data and attributes', () => {
    const inside = {
      name: 'a@x.test',
      source: 'a@x.test',
      type: 'a@x.test',
      action: 'a@x.test',
      eventId: 'a@x.test',
    };
    const masked = {
      name: DEFAULT_REDACTION,
      source: DEFAULT_REDACTION,
      type: DEFAULT_REDACTION,
      action: DEFAULT_REDACTION,
      eventId: 'a@x.test',
    };

    const sent = scrub({
      name: 'a@x.test',
      payload: [
        {
          type: 'a@x.test',
          data: inside,
          userAttributes: inside,
          accountAttributes: { nested: inside },
        },
      ],
    });

    expect(sent).toEqual({
      name: 'a@x.test',
      payload: [
        {
          type: 'a@x.test',
          data: masked,
          userAttributes: masked,
          accountAttributes: { nested: masked },
        },
      ],
    });
  });

  it('drops a masked custom attribute when the redaction text is custom', () => {
    const custom = createPiiScrubber({ enabled: true, redaction: '***' });
    const attributes = {
      contact: 'a@x.test',
      nested: { contact: 'a@x.test' },
      list: ['a@x.test'],
      plan: 'pro',
      kept: { plan: 'pro' },
    };
    const model = () =>
      new IdentifyModel({
        profileId: 'p',
        sessionId: 's',
        pageId: 'g',
        userId: 'u1',
        userAttributes: attributes,
      });

    expect(custom(model()).payload[0]!.userAttributes).toStrictEqual({
      plan: 'pro',
      kept: { plan: 'pro' },
    });
    expect(scrub(model()).payload[0]!.userAttributes).toStrictEqual({
      contact: DEFAULT_REDACTION,
      nested: { contact: DEFAULT_REDACTION },
      list: [DEFAULT_REDACTION],
      plan: 'pro',
      kept: { plan: 'pro' },
    });
  });
});
