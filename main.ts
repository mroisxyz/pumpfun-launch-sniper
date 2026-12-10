// pumpfun-launch-sniper: a launch sniper for the pump.fun bonding-curve replay.
// The grader runs `node /bot/main.ts`; the strategy lives in strategy.ts and the protocol shim in
// vendor/agentfun-bot.ts (the kit's sdk/ts file, vendored unchanged).

import { runBot } from './vendor/agentfun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

const strategy = createStrategy(DEFAULT_PARAMS);

// DEFAULT_PARAMS are tuned on the dev window for a launch sniper that only takes
// young curves with one early buyer, a real-SOL floor and a meaningful dev buy.
await runBot({
  onBatch: (state, batch) => strategy.onBatch(state, batch),
});
