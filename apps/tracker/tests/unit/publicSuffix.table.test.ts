import { describe, expect, it, vi } from 'vitest';
import {
  extractEtldPlusOne,
  isHostOnlyTarget,
} from '../../src/shared/publicSuffix.ts';

/**
 * One assertion per entry of the two-label suffix table. The table is a Set of string
 * literals, so a test that checks a handful of them leaves every other entry free to be
 * emptied or dropped unnoticed (Stryker's StringLiteral mutants). Each suffix here must
 * keep a third label: `shop.example.<suffix>` registers as `example.<suffix>`, never as
 * the bare suffix. The list is a pin, not a copy to keep in sync by eye: if a suffix is
 * removed from the heuristic on purpose, delete it here in the same commit.
 */
const TWO_LABEL_SUFFIXES = [
  'co.uk',
  'org.uk',
  'me.uk',
  'ltd.uk',
  'plc.uk',
  'net.uk',
  'sch.uk',
  'ac.uk',
  'gov.uk',
  'mod.uk',
  'nhs.uk',
  'police.uk',
  'com.au',
  'net.au',
  'org.au',
  'edu.au',
  'gov.au',
  'asn.au',
  'id.au',
  'co.nz',
  'net.nz',
  'org.nz',
  'ac.nz',
  'geek.nz',
  'govt.nz',
  'school.nz',
  'co.jp',
  'ne.jp',
  'or.jp',
  'ac.jp',
  'go.jp',
  'gr.jp',
  'ed.jp',
  'lg.jp',
  'co.kr',
  'ne.kr',
  'or.kr',
  're.kr',
  'go.kr',
  'ac.kr',
  'com.cn',
  'net.cn',
  'org.cn',
  'gov.cn',
  'edu.cn',
  'ac.cn',
  'com.tw',
  'net.tw',
  'org.tw',
  'gov.tw',
  'edu.tw',
  'com.hk',
  'net.hk',
  'org.hk',
  'edu.hk',
  'gov.hk',
  'idv.hk',
  'com.sg',
  'net.sg',
  'org.sg',
  'edu.sg',
  'gov.sg',
  'co.in',
  'net.in',
  'org.in',
  'gen.in',
  'firm.in',
  'ind.in',
  'ac.in',
  'edu.in',
  'res.in',
  'gov.in',
  'com.br',
  'net.br',
  'org.br',
  'gov.br',
  'edu.br',
  'com.mx',
  'net.mx',
  'org.mx',
  'edu.mx',
  'gob.mx',
  'com.ar',
  'net.ar',
  'org.ar',
  'edu.ar',
  'gob.ar',
  'com.co',
  'net.co',
  'org.co',
  'edu.co',
  'gov.co',
  'com.pe',
  'com.ve',
  'com.ec',
  'com.uy',
  'com.py',
  'com.bo',
  'com.do',
  'co.cr',
  'com.gt',
  'co.za',
  'org.za',
  'net.za',
  'web.za',
  'gov.za',
  'ac.za',
  'co.il',
  'org.il',
  'net.il',
  'ac.il',
  'gov.il',
  'com.tr',
  'net.tr',
  'org.tr',
  'gen.tr',
  'edu.tr',
  'gov.tr',
  'com.ru',
  'net.ru',
  'org.ru',
  'com.ua',
  'net.ua',
  'org.ua',
  'in.ua',
  'com.pl',
  'net.pl',
  'org.pl',
  'edu.pl',
  'gov.pl',
  'com.es',
  'org.es',
  'nom.es',
  'gob.es',
  'edu.es',
  'com.pt',
  'org.pt',
  'gov.pt',
  'com.gr',
  'net.gr',
  'org.gr',
  'edu.gr',
  'com.cy',
  'com.mt',
  'co.hu',
  'com.hr',
  'com.ro',
  'com.ee',
  'com.lv',
  'co.ke',
  'co.tz',
  'co.ug',
  'com.ng',
  'com.gh',
  'com.eg',
  'com.sa',
  'com.ae',
  'com.qa',
  'com.kw',
  'com.bh',
  'com.om',
  'com.lb',
  'com.jo',
  'com.pk',
  'com.bd',
  'com.np',
  'com.lk',
  'com.my',
  'com.ph',
  'com.vn',
  'co.th',
  'in.th',
  'go.th',
  'ac.th',
  'co.id',
  'or.id',
  'web.id',
  'ac.id',
  'myshopify.com',
  'shopifypreview.com',
  'github.io',
  'github.dev',
  'gitlab.io',
  'vercel.app',
  'netlify.app',
  'netlify.com',
  'pages.dev',
  'workers.dev',
  'herokuapp.com',
  'appspot.com',
  'web.app',
  'firebaseapp.com',
  'azurewebsites.net',
  'cloudfront.net',
  'amplifyapp.com',
  'elasticbeanstalk.com',
  'onrender.com',
  'fly.dev',
  'railway.app',
  'surge.sh',
  'glitch.me',
  'blogspot.com',
  'wordpress.com',
  'wixsite.com',
  'webflow.io',
  'bigcartel.com',
  'squarespace.com',
  'weeblysite.com',
  'bubbleapps.io',
  'framer.website',
  'ngrok.io',
  'ngrok.app',
  'loca.lt',
  'trycloudflare.com',
];

/**
 * The module is re-evaluated INSIDE each case on purpose. The suffix Set is built when the
 * module loads, and Stryker only attributes a load-time mutant to a test when the load
 * happens while that test runs; a statically imported module is attributed to no test, so
 * the table mutants would run against whichever other test happens to re-import it.
 */
describe('every two-label suffix keeps its registrable third label', () => {
  it.each(TWO_LABEL_SUFFIXES)('%s', async (suffix) => {
    vi.resetModules();
    const fresh = await import('../../src/shared/publicSuffix.ts');
    expect(fresh.extractEtldPlusOne(`shop.example.${suffix}`)).toBe(
      `example.${suffix}`,
    );
  });
});

describe('extractEtldPlusOne normalisation', () => {
  it('ignores a trailing dot and letter case', () => {
    expect(extractEtldPlusOne('www.Example.COM.')).toBe('example.com');
    expect(extractEtldPlusOne('WWW.Example.Co.UK.')).toBe('example.co.uk');
  });

  it('strips only one trailing dot at the end, not dots inside', () => {
    expect(extractEtldPlusOne('a.b.example.com')).toBe('example.com');
  });

  it('drops empty labels', () => {
    expect(extractEtldPlusOne('a..example.com')).toBe('example.com');
  });

  it('returns two-label hosts whole and empty input as empty', () => {
    expect(extractEtldPlusOne('example.com')).toBe('example.com');
    expect(extractEtldPlusOne('')).toBe('');
    expect(extractEtldPlusOne(undefined as unknown as string)).toBe('');
  });

  it('does not treat a bare suffix with only two labels as registrable-plus-one', () => {
    expect(extractEtldPlusOne('co.uk')).toBe('co.uk');
    expect(extractEtldPlusOne('example.co.uk')).toBe('example.co.uk');
  });
});

describe('isHostOnlyTarget', () => {
  it('is true for IPv4 literals of every digit width', () => {
    for (const ip of [
      '1.2.3.4',
      '127.0.0.1',
      '255.255.255.255',
      '10.20.30.40',
      '192.168.100.200',
    ]) {
      expect(isHostOnlyTarget(ip)).toBe(true);
    }
  });

  it('is false for near-misses that are real hostnames', () => {
    for (const host of [
      '1.2.3',
      '1.2.3.4.5',
      '1234.1.1.1',
      '1.2.3.4a',
      'x1.2.3.4',
      'a.2.3.4',
      '1.2.3.4.com',
    ]) {
      expect(isHostOnlyTarget(host)).toBe(false);
    }
  });

  it('is true for IPv6, bracketed or not, empty and single-label hosts', () => {
    expect(isHostOnlyTarget('[::1]')).toBe(true);
    expect(isHostOnlyTarget('::1')).toBe(true);
    expect(isHostOnlyTarget('[fe80::1]')).toBe(true);
    expect(isHostOnlyTarget('2001:db8::1')).toBe(true);
    expect(isHostOnlyTarget('')).toBe(true);
    expect(isHostOnlyTarget('localhost')).toBe(true);
    expect(isHostOnlyTarget('intranet')).toBe(true);
  });

  it('is false for a dotted hostname', () => {
    expect(isHostOnlyTarget('example.com')).toBe(false);
    expect(isHostOnlyTarget('a.b')).toBe(false);
  });
});
