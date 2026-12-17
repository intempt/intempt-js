import { readBooleanParam } from '../../tracker/src/shared/readBooleanParam.ts';

export function resolveShopify(
  script: Pick<HTMLScriptElement, 'src'> | null,
): boolean {
  if (!script?.src) return false;
  try {
    return (
      readBooleanParam(new URL(script.src).searchParams, 'shopify') ?? false
    );
  } catch {
    return false;
  }
}
