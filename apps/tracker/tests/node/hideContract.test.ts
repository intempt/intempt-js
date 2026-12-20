import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';

// Node tier, not the jsdom unit tier: this suite only reads source files
// through node:fs and needs no DOM (it failed to load under jsdom with
// "No such built-in module: node:").
import {
  CHOOSE_CONTRACT_VERSION,
  CHOOSE_FILE,
  CHOOSE_GLOBAL,
  HIDE_CAP_MS,
  VARIANT_TAG,
} from '../../src/modification/hideContract.ts';
import { VARIANT_ELEMENT } from '../../src/modification/variantElement.ts';

const source = (path: string) =>
  readFileSync(new URL(path, import.meta.url), 'utf8');

describe('hide contract between the launcher and the lazy choose file', () => {
  it('the variant element is registered under the contract tag', () => {
    expect(VARIANT_ELEMENT).toBe(VARIANT_TAG);
    expect(VARIANT_TAG).toBe('intempt-variant');
  });

  it('the spec hide cap is 1 s', () => {
    expect(HIDE_CAP_MS).toBe(1000);
  });

  it('the launcher cap timer and the element both read HIDE_CAP_MS', () => {
    expect(source('../../../src/entries/launcher.ts')).toMatch(
      /setTimeout\([\s\S]*?HIDE_CAP_MS\)/,
    );
    expect(source('../../../src/modification/variantElement.ts')).toContain(
      'HIDE_CAP_MS - (Date.now()',
    );
  });

  it('the choose file hands over its version and entry on the contract global', () => {
    const choose = source('../../../src/entries/choose.iife.ts');
    expect(choose).toContain('CHOOSE_GLOBAL');
    expect(choose).toContain('CHOOSE_CONTRACT_VERSION');
    expect(CHOOSE_GLOBAL).toBe('__intemptChoose');
    expect(CHOOSE_CONTRACT_VERSION).toBe(1);
  });

  it('the lazy file name is the one the launcher requests and the workflow publishes', () => {
    expect(CHOOSE_FILE).toBe('intempt-js-choose.js');
    expect(source('../../../src/entries/launcher.ts')).toContain(
      'v1/${CHOOSE_FILE}',
    );
  });
});
