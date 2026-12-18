import { afterEach, beforeEach, expect, it } from 'vitest';
import { browserDeps, type ChooseEntry } from '../../src/entries/launcher.ts';
import { CHOOSE_GLOBAL } from '../../src/modification/hideContract.ts';
import { EnvConfig } from '../../src/shared/envConfig.ts';

const CDN = 'https://cdn.intempt.com/v1/intempt.min.js';
const holder = window as unknown as Record<string, unknown>;

// The loader injects the script and reads its entry from the window global on load.
const injected = (): HTMLScriptElement =>
  document.head.querySelector('script') as HTMLScriptElement;

function reset(): void {
  document.head.innerHTML = '';
  delete holder[CHOOSE_GLOBAL];
}

beforeEach(() => {
  EnvConfig.initFromValues({ VITE_CDN_LINK: CDN });
  reset();
});
afterEach(reset);

it('injects the choose file beside the launcher as an async script and resolves with its entry', async () => {
  const pending = browserDeps().loadChoose();
  const script = injected();
  expect(new URL(script.src).pathname).toBe('/v1/intempt-js-choose.js');
  expect(script.async).toBe(true);
  expect(script.getAttribute('nonce')).toBeNull();
  const entry: ChooseEntry = {
    version: 1,
    init: async () => {},
    release: () => {},
  };
  holder[CHOOSE_GLOBAL] = entry;
  script.dispatchEvent(new Event('load'));
  await expect(pending).resolves.toBe(entry);
  expect(holder[CHOOSE_GLOBAL]).toBeUndefined();
});

it('rejects when the file loads without its entry on the window', async () => {
  const pending = browserDeps().loadChoose();
  injected().dispatchEvent(new Event('load'));
  await expect(pending).rejects.toThrow('choose file loaded without its entry');
});

it('rejects when the file fails to load', async () => {
  const pending = browserDeps().loadChoose();
  injected().dispatchEvent(new Event('error'));
  await expect(pending).rejects.toThrow('choose file failed to load');
});
