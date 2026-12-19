import "dotenv/config";
import { z } from "zod/v4";

const envSchema = z.object({
  // Core
  DISCORD_TOKEN: z.string().min(1, "DISCORD_TOKEN is required"),
  DISCORD_CLIENT_ID: z.string().min(1, "DISCORD_CLIENT_ID is required"),
  DATABASE_URL: z.string().min(1, "DATABASE_URL is required"),
  NODE_ENV: z
    .enum(["development", "production", "test"])
    .default("development"),

  // Polymarket
  POLYMARKET_GAMMA_URL: z.url().default("https://gamma-api.polymarket.com"),
  POLYMARKET_CLOB_URL: z.url().default("https://clob.polymarket.com"),
  POLYMARKET_DATA_URL: z.url().default("https://data-api.polymarket.com"),

  // Polling
  POLL_CYCLE_MS: z.coerce.number().int().positive().default(3_600_000), // 60min
  RESOLUTION_CHECK_CRON: z.string().default("*/30 * * * *"),
  ON_DEMAND_CACHE_TTL_MS: z.coerce.number().int().positive().default(60_000),
  CLOSE_BET_PRICE_MAX_AGE_MS: z.coerce
    .number()
    .int()
    .positive()
    .default(30_000),
  POLL_MAX_BATCH_SIZE: z.coerce.number().int().positive().default(100),

  // Points economy
  DEFAULT_STARTING_POINTS: z.coerce.number().int().positive().default(1000),
  DEFAULT_MAX_BET: z.coerce.number().int().positive().default(500),
  DEFAULT_MIN_BET: z.coerce.number().int().positive().default(10),
  DEFAULT_DAILY_BONUS: z.coerce.number().int().positive().default(100),
  MAX_ACTIVE_BETS_PER_USER: z.coerce.number().int().positive().default(10),
  MAX_ACTIVE_BETS_PER_MARKET: z.coerce.number().int().positive().default(3),
  MAX_PAYOUT_MULTIPLIER: z.coerce.number().positive().default(20),
  // Book-quality gates. Bets are priced off the real order book, so a market
  // with a wide spread or no depth produces a meaningless quote (a 0.02/0.93
  // book midpoints to "48%" while the only real offer is 93c). Reject those
  // rather than hand out free payout multipliers.
  MAX_BET_SPREAD: z.coerce.number().positive().max(1).default(0.08),
  MIN_MARKET_LIQUIDITY: z.coerce.number().nonnegative().default(500),
  // Minimum hours a bet must be held before the user can manually close it
  // early (anti-spam). 0 disables the cooldown. Does not affect auto-resolve.
  DEFAULT_CLOSE_BET_COOLDOWN_HOURS: z.coerce
    .number()
    .int()
    .nonnegative()
    .default(24),

  // Logging
  LOG_LEVEL: z.enum(["debug", "info", "warn", "error"]).default("info"),

  // AI summary. Works with any OpenAI-compatible chat completions API
  // (OpenRouter, OpenAI, Groq, Together, a local server, ...); AI_BASE_URL is
  // the API root that `/chat/completions` is appended to. Feature is gated on
  // BOTH key and model being set. AI_MODEL accepts a comma-separated list;
  // later entries are tried as fallbacks when an earlier one is rate-limited,
  // truncated, or times out.
  AI_BASE_URL: z
    .url()
    .default("https://openrouter.ai/api/v1")
    .transform((v) => v.replace(/\/+$/, "")),
  AI_API_KEY: z.string().optional(),
  AI_MODEL: z
    .string()
    .optional()
    .transform((v) =>
      v
        ? v
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean)
        : [],
    ),
  AI_SUMMARY_CACHE_TTL_MS: z.coerce
    .number()
    .int()
    .positive()
    .default(86_400_000), // 24h
  // Per-request timeout. Free reasoning models can take well over 15s to
  // finish a non-streamed completion.
  AI_SUMMARY_TIMEOUT_MS: z.coerce.number().int().positive().default(60_000), // 60s
});

const result = envSchema.safeParse(process.env);

if (!result.success) {
  console.error("Invalid environment configuration:");
  console.error(z.prettifyError(result.error));
  process.exit(1);
}

export const config = result.data;
export type Config = typeof config;
