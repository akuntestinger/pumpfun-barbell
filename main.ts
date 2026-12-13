// Pump.fun Paper Sprint: Sharpest 6h Trader Wins — bot entrypoint.
//
// Builds the barbell probe+runner strategy from strategy.ts with its shipped
// parameters and hands its batch handler to the replay runner in the
// vendored protocol shim under vendor/. The grader executes this file
// directly, so it stays a plain top-level module: construct, wire up, start.

import { runBot } from "./vendor/agentfun-bot.ts";
import type { Batch, BotState, OrderInput } from "./vendor/agentfun-bot.ts";
import { createStrategy, DEFAULT_PARAMS } from "./strategy.ts";

// One strategy instance for the whole run, using the shipped defaults.
const barbell = createStrategy(DEFAULT_PARAMS);

// Route each replayed batch through the strategy and return its orders.
function handleBatch(state: BotState, batch: Batch): OrderInput[] {
  return barbell.onBatch(state, batch);
}

await runBot({ onBatch: handleBatch });
