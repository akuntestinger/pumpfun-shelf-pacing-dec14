// Second-wave shelf core + fee-floor pacing: a deterministic paper-trading
// bot for make.fun's pumpfun-replay template (pumpfun-forward-6h).
// The strategy lives in strategy.ts; vendor/makefun-bot.ts is the kit SDK.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
