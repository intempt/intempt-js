import { init } from 'intemptjs';
import { resolveShopify } from './shopify.ts';
import { resolveToken } from './token.ts';

// `document.currentScript` is null once this script has finished running, so it is read here, synchronously.
const script =
  typeof document === 'undefined'
    ? null
    : (document.currentScript as HTMLScriptElement | null);
const token = resolveToken(
  script,
  (globalThis as { __INTEMPT_TOKEN__?: unknown }).__INTEMPT_TOKEN__,
);
const shopify = resolveShopify(script);

if (token) {
  try {
    init({ token, shopify });
  } catch (error) {
    console.warn('[intempt] launcher failed to start', error);
  }
}
