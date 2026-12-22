import { describe, expect, it } from 'vitest';
import { sanitizeCssStyle } from '../../src/modification/variantBody.ts';

describe('sanitizeCssStyle box and font shorthands (UC-107)', () => {
  it.each([
    ['padding: 16px', 'padding: 16px'],
    ['margin: 8px 0', 'margin: 8px 0'],
    ['border: 1px solid red', 'border: 1px solid red'],
    ['border-top: 2px dashed blue', 'border-top: 2px dashed blue'],
    ['border-right: 1px solid red', 'border-right: 1px solid red'],
    ['border-bottom: 1px solid red', 'border-bottom: 1px solid red'],
    ['border-left: 1px solid red', 'border-left: 1px solid red'],
    ['inset: 0', 'inset: 0'],
    ['font: 14px/1.4 serif', 'font: 14px/1.4 serif'],
  ])('keeps %s', (input, expected) => {
    expect(sanitizeCssStyle(input)).toBe(expected);
  });

  it.each([
    'background: url(https://evil.test/x.png)',
    'background: red',
    'background: image-set("https://evil.test/x.png" 1x)',
    'border: 1px solid url(https://evil.test/x)',
    'padding: expression(alert(1))',
    'font: 14px url(https://evil.test/f.woff)',
  ])('drops %s', (input) => {
    expect(sanitizeCssStyle(input)).toBe('');
  });

  it('keeps background-color and drops background next to a shorthand that passes', () => {
    expect(sanitizeCssStyle('background-color: red')).toBe(
      'background-color: red',
    );
    expect(
      sanitizeCssStyle(
        'padding: 16px; background: url(https://evil.test/x.png); color: red',
      ),
    ).toBe('padding: 16px; color: red');
  });
});
