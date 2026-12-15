// Pump.fun 6H Paper Sprint entry: confirmed-rise pyramid bot (main tier targets
// 1.6 SOL per sell-free runner at real reserve >= 25 SOL; see strategy.ts).
// The grader runs `node /bot/main.ts`; the strategy lives in strategy.ts and the
// SDK shim is the kit's sdk/ts/makefun-bot.ts, vendored byte for byte.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, CANDIDATE_A } from './strategy.ts';

await runBot(createStrategy(CANDIDATE_A));
