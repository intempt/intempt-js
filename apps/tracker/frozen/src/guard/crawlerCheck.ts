import { createGuardContext } from './trackingGuard.checker.ts';
import { createCrawlerBotBlockGuard } from './trackingGuard.conditions.ts';

const isCrawlerContext = createCrawlerBotBlockGuard();

/**
 * The npm tracker and modification entries never run `main.ts`, so its guard manager does not
 * protect them; they ask the same crawler predicate directly. `allow_bots` is not honoured here:
 * it is a flag on the core script URL, and these entries have no script tag to read it from.
 */
export function isCrawlerPage(): boolean {
  return isCrawlerContext(createGuardContext());
}
