import { config } from "../config.js";
import { logger } from "../utils/logger.js";

// ─── Normalized types (what our code uses) ────────────────────────────────────

export interface GammaMarket {
  id: string;
  conditionId: string;
  question: string;
  slug: string;
  outcomes: string[];
  outcomePrices: number[];
  clobTokenIds: string[];
  active: boolean;
  closed: boolean;
  endDate: string | null;
  image: string | null;
  icon: string | null;
  description: string;
  volume: number;
  volume24hr: number;
  // Book quality, straight from Gamma. `spread` is bestAsk - bestBid on the
  // YES token; a wide one means outcomePrices is a midpoint of nothing.
  liquidity: number;
  spread: number | null;
  bestBid: number | null;
  bestAsk: number | null;
  oneWeekPriceChange: number | null;
  oneMonthPriceChange: number | null;
  negRisk: boolean;
  negRiskMarketID: string;
  groupItemTitle?: string;
  // Populated when fetched via /markets?id= endpoint
  events?: GammaEvent[];
  /** The parent event's series cadence; see `GammaEvent.recurrence`. */
  recurrence: string | null;
}

export interface GammaEvent {
  id: string;
  slug: string;
  title: string;
  description: string;
  image: string | null;
  icon: string | null;
  active: boolean;
  closed: boolean;
  endDate: string | null;
  negRisk: boolean;
  markets: GammaMarket[];
  commentCount: number;
  volume: number;
  volume24hr: number;
  /** Cadence of the Gamma series this event belongs to ("5m", "hourly", "daily", …); null for one-offs. */
  recurrence: string | null;
}

// biome-ignore lint/suspicious/noExplicitAny: raw external API shape; parsed at boundaries below
type RawApiObject = Record<string, any>;

// ─── Cache ────────────────────────────────────────────────────────────────────

interface CacheEntry<T> {
  data: T;
  expiresAt: number;
}

class TTLCache<T> {
  private store = new Map<string, CacheEntry<T>>();

  get(key: string): T | null {
    const entry = this.store.get(key);
    if (!entry) return null;
    if (Date.now() > entry.expiresAt) {
      this.store.delete(key);
      return null;
    }
    return entry.data;
  }

  set(key: string, data: T, ttlMs: number) {
    this.store.set(key, { data, expiresAt: Date.now() + ttlMs });
  }

  delete(key: string) {
    this.store.delete(key);
  }
}

const marketCache = new TTLCache<GammaMarket>();
const eventCache = new TTLCache<GammaEvent>();
const priceCache = new TTLCache<number>();
const quoteCache = new TTLCache<TokenQuote>();
const historyCache = new TTLCache<PricePoint[]>();
const tagsCache = new TTLCache<GammaTag[]>();

const MARKET_CACHE_TTL = config.ON_DEMAND_CACHE_TTL_MS; // 60s
const PRICE_CACHE_TTL = 10_000; // 10s
const HISTORY_CACHE_TTL = 60_000; // 60s — bucket boundaries are coarse anyway
const TAGS_CACHE_TTL = 60 * 60_000; // 1h — Polymarket categories rarely change

export interface PricePoint {
  t: number; // unix seconds
  p: number; // 0..1
}

export type PriceHistoryInterval = "1h" | "6h" | "1d" | "1w" | "1m" | "max";

export interface GammaTag {
  id: string;
  slug: string;
  label: string;
}

// ─── Fetch helpers ────────────────────────────────────────────────────────────

async function fetchWithRetry(
  url: string,
  options: RequestInit = {},
  retries = 2,
): Promise<Response> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10_000);
  const method = options.method ?? "GET";
  const reqBody = options.body ? ` body=${String(options.body)}` : "";
  const startedAt = Date.now();

  logger.debug(`API -> ${method} ${url}${reqBody}`);

  try {
    const response = await fetch(url, {
      ...options,
      signal: controller.signal,
    });
    const durationMs = Date.now() - startedAt;

    if (response.status === 429 && retries > 0) {
      const retryAfter = parseInt(
        response.headers.get("retry-after") || "2",
        10,
      );
      logger.warn(
        `API 429 ${method} ${url} (${durationMs}ms) — retrying in ${retryAfter}s`,
      );
      await new Promise((r) => setTimeout(r, retryAfter * 1000));
      return fetchWithRetry(url, options, retries - 1);
    }

    if (!response.ok) {
      const resBody = await response.text().catch(() => "(unreadable)");
      logger.debug(
        `API <- ${response.status} ${method} ${url} (${durationMs}ms)${reqBody} -> ${resBody}`,
      );
      throw new Error(`API error ${response.status}: ${response.statusText}`);
    }

    const cloned = response.clone();
    const resBody = await cloned.text().catch(() => "(unreadable)");
    const bodyPreview =
      resBody.length > 500
        ? `${resBody.slice(0, 500)}…(${resBody.length}b)`
        : resBody;
    logger.debug(
      `API <- ${response.status} ${method} ${url} (${durationMs}ms) ${bodyPreview}`,
    );

    return response;
  } finally {
    clearTimeout(timeout);
  }
}

// ─── Parsers ──────────────────────────────────────────────────────────────────
// The Gamma API is consistently camelCase across all endpoints.

/**
 * Normalize an image/icon URL into a well-formed one. Polymarket's S3 asset
 * URLs sometimes contain raw spaces (e.g. ".../soccer ball-….png"), which
 * Discord rejects with URL_TYPE_INVALID_URL when used as an embed thumbnail.
 * The WHATWG URL parser percent-encodes those; anything unparseable → null.
 */
function sanitizeImageUrl(url: unknown): string | null {
  if (typeof url !== "string" || url === "") return null;
  try {
    return new URL(url).href;
  } catch {
    return null;
  }
}

function parseMarket(raw: RawApiObject): GammaMarket {
  return {
    id: String(raw.id),
    conditionId: raw.conditionId ?? "",
    question: raw.question ?? "",
    slug: raw.slug ?? "",
    outcomes: safeJsonParse(raw.outcomes, []),
    outcomePrices: safeJsonParse(raw.outcomePrices, []).map(Number),
    clobTokenIds: safeJsonParse(raw.clobTokenIds, []),
    active: raw.active ?? false,
    closed: raw.closed ?? false,
    endDate: raw.endDate ?? null,
    image: sanitizeImageUrl(raw.image),
    icon: sanitizeImageUrl(raw.icon),
    description: raw.description ?? "",
    volume: parseFloat(raw.volume ?? "0"),
    volume24hr: raw.volume24hr ?? 0,
    liquidity: parseFloat(raw.liquidity ?? "0") || 0,
    spread: numOrNull(raw.spread),
    bestBid: numOrNull(raw.bestBid),
    bestAsk: numOrNull(raw.bestAsk),
    oneWeekPriceChange: raw.oneWeekPriceChange ?? null,
    oneMonthPriceChange: raw.oneMonthPriceChange ?? null,
    negRisk: raw.negRisk ?? false,
    negRiskMarketID: raw.negRiskMarketID ?? raw.questionID ?? "",
    groupItemTitle: raw.groupItemTitle ?? undefined,
    events: raw.events?.map(parseEvent),
    recurrence: raw.events?.[0]?.series?.[0]?.recurrence ?? null,
  };
}

function parseEvent(raw: RawApiObject): GammaEvent {
  const recurrence: string | null = raw.series?.[0]?.recurrence ?? null;
  const allMarkets: GammaMarket[] = (raw.markets ?? [])
    .map(parseMarket)
    .map((m: GammaMarket) => ({
      ...m,
      recurrence: m.recurrence ?? recurrence,
    }));
  // Drop untraded placeholder sub-markets (neg-risk events pre-create slots
  // like "Person A" at 50% with zero volume). Keep closed/resolved markets so
  // history still renders; fall back to the full list if everything is empty.
  const real = allMarkets.filter((m) => m.closed || m.volume > 0);
  const markets = real.length > 0 ? real : allMarkets;

  return {
    id: String(raw.id),
    slug: raw.slug ?? "",
    title: raw.title ?? "",
    description: raw.description ?? "",
    image: sanitizeImageUrl(raw.image),
    icon: sanitizeImageUrl(raw.icon),
    active: raw.active ?? false,
    closed: raw.closed ?? false,
    endDate: raw.endDate ?? null,
    negRisk: raw.negRisk ?? false,
    markets,
    commentCount: raw.commentCount ?? 0,
    volume:
      typeof raw.volume === "string"
        ? parseFloat(raw.volume)
        : (raw.volume ?? 0),
    volume24hr: raw.volume24hr ?? 0,
    recurrence,
  };
}

function numOrNull(v: unknown): number | null {
  if (v == null) return null;
  const n = typeof v === "string" ? parseFloat(v) : Number(v);
  return Number.isFinite(n) ? n : null;
}

function safeJsonParse<T>(str: string | T | null | undefined, fallback: T): T {
  if (str == null) return fallback;
  if (typeof str !== "string") return str;
  try {
    const parsed = JSON.parse(str);
    return parsed ?? fallback;
  } catch {
    return fallback;
  }
}

// ─── Gamma API ────────────────────────────────────────────────────────────────

export async function searchMarkets(query: string): Promise<GammaEvent[]> {
  logger.debug(`search: query=${JSON.stringify(query)}`);
  const url = `${config.POLYMARKET_GAMMA_URL}/public-search?q=${encodeURIComponent(query)}&limit_per_type=50`;
  const response = await fetchWithRetry(url);
  const data = (await response.json()) as {
    events?: RawApiObject[];
    pagination?: unknown;
  };

  const rawEvents = data.events ?? [];
  const results: GammaEvent[] = [];

  for (const rawEvent of rawEvents) {
    const parsed = parseEvent(rawEvent);
    if (isShortWindow(parsed)) continue;
    eventCache.set(`event:${parsed.id}`, parsed, MARKET_CACHE_TTL);
    for (const m of parsed.markets) {
      if (!m.conditionId) continue;
      const withParent = { ...m, events: [parsed] };
      marketCache.set(`market:${m.conditionId}`, withParent, MARKET_CACHE_TTL);
    }
    results.push(parsed);
  }

  logger.debug(
    `search: query=${JSON.stringify(query)} -> ${results.length} events`,
  );
  return results;
}

export async function getTrendingMarkets(
  limit: number = 5,
): Promise<GammaEvent[]> {
  const url = `${config.POLYMARKET_GAMMA_URL}/events?active=true&closed=false&order=volume24hr&ascending=false&limit=${limit}`;
  const response = await fetchWithRetry(url);
  const raw = (await response.json()) as RawApiObject[];
  const results = raw.map(parseEvent).filter((e) => !isShortWindow(e));

  for (const event of results) {
    eventCache.set(`event:${event.id}`, event, MARKET_CACHE_TTL);
    for (const m of event.markets) {
      if (!m.conditionId) continue;
      const withParent = { ...m, events: [event] };
      marketCache.set(`market:${m.conditionId}`, withParent, MARKET_CACHE_TTL);
    }
  }

  return results;
}

/**
 * Newly-listed multi-day events. `order=createdAt` is unusable on Polymarket —
 * the top of that sort is dominated by auto-generated 5-minute crypto up/down
 * markets. `order=startDate` ("recently went live") plus an `end_date_min`
 * floor reliably surfaces substantive multi-day stuff.
 */
export async function getNewEvents(
  limit: number = 50,
  minDaysOut: number = 7,
): Promise<GammaEvent[]> {
  const endDateMin = new Date(
    Date.now() + minDaysOut * 86_400_000,
  ).toISOString();
  const params = new URLSearchParams({
    active: "true",
    closed: "false",
    order: "startDate",
    ascending: "false",
    end_date_min: endDateMin,
    liquidity_min: "1000",
    // Sports floods this list with daily auto-generated match markets. Users
    // who want sports can browse `/market category sports` explicitly.
    exclude_tag_id: "1",
    limit: String(limit),
  });
  const url = `${config.POLYMARKET_GAMMA_URL}/events?${params}`;
  const response = await fetchWithRetry(url);
  const raw = (await response.json()) as RawApiObject[];
  const results = raw.map(parseEvent).filter((e) => !isShortWindow(e));

  for (const event of results) {
    eventCache.set(`event:${event.id}`, event, MARKET_CACHE_TTL);
    for (const m of event.markets) {
      if (!m.conditionId) continue;
      const withParent = { ...m, events: [event] };
      marketCache.set(`market:${m.conditionId}`, withParent, MARKET_CACHE_TTL);
    }
  }
  return results;
}

export async function getEventsByTag(
  tagSlug: string,
  limit: number = 50,
): Promise<GammaEvent[]> {
  const params = new URLSearchParams({
    active: "true",
    closed: "false",
    order: "volume24hr",
    ascending: "false",
    tag_slug: tagSlug,
    limit: String(limit),
  });
  const url = `${config.POLYMARKET_GAMMA_URL}/events?${params}`;
  const response = await fetchWithRetry(url);
  const raw = (await response.json()) as RawApiObject[];
  const results = raw.map(parseEvent).filter((e) => !isShortWindow(e));

  for (const event of results) {
    eventCache.set(`event:${event.id}`, event, MARKET_CACHE_TTL);
    for (const m of event.markets) {
      if (!m.conditionId) continue;
      const withParent = { ...m, events: [event] };
      marketCache.set(`market:${m.conditionId}`, withParent, MARKET_CACHE_TTL);
    }
  }
  return results;
}

/**
 * Tags ordered by id asc — the lowest IDs are Polymarket's "founding"
 * top-level categories (Sports, Politics, Crypto, …). Filtered to tags that
 * appear on at least one currently-active event so autocomplete doesn't
 * surface stale categories with nothing to browse. `/tags` itself has no
 * has-events field, so we aggregate from a snapshot of top events.
 */
export async function getAllTags(): Promise<GammaTag[]> {
  const cached = tagsCache.get("all");
  if (cached) return cached;

  const tagsUrl = `${config.POLYMARKET_GAMMA_URL}/tags?order=id&ascending=true&limit=500`;
  const eventsUrl =
    `${config.POLYMARKET_GAMMA_URL}/events` +
    `?active=true&closed=false&order=volume24hr&ascending=false&limit=500`;
  const [tagsResponse, eventsResponse] = await Promise.all([
    fetchWithRetry(tagsUrl),
    fetchWithRetry(eventsUrl),
  ]);
  const rawTags = (await tagsResponse.json()) as RawApiObject[];
  const rawEvents = (await eventsResponse.json()) as RawApiObject[];

  const liveSlugs = new Set<string>();
  for (const e of rawEvents) {
    for (const t of (e.tags ?? []) as RawApiObject[]) {
      if (t.slug) liveSlugs.add(String(t.slug));
    }
  }

  const tags: GammaTag[] = rawTags
    .map((t) => ({
      id: String(t.id),
      slug: String(t.slug ?? ""),
      label: String(t.label ?? ""),
    }))
    .filter((t) => t.slug && t.label && liveSlugs.has(t.slug));
  tagsCache.set("all", tags, TAGS_CACHE_TTL);
  return tags;
}

export async function getEventBySlug(slug: string): Promise<GammaEvent | null> {
  const url = `${config.POLYMARKET_GAMMA_URL}/events?slug=${encodeURIComponent(slug)}`;
  const response = await fetchWithRetry(url);
  const raw = (await response.json()) as RawApiObject[];
  const [first] = raw;
  if (!first) return null;

  const event = parseEvent(first);
  eventCache.set(`event:${event.id}`, event, MARKET_CACHE_TTL);
  for (const m of event.markets) {
    if (!m.conditionId) continue;
    const withParent = { ...m, events: [event] };
    marketCache.set(`market:${m.conditionId}`, withParent, MARKET_CACHE_TTL);
  }
  return event;
}

export async function getMarketById(
  marketId: string,
): Promise<GammaMarket | null> {
  const url = `${config.POLYMARKET_GAMMA_URL}/markets?id=${encodeURIComponent(marketId)}`;
  const response = await fetchWithRetry(url);
  const raw = (await response.json()) as RawApiObject[];
  const [first] = raw ?? [];
  if (!first) return null;

  const market = parseMarket(first);
  if (market.conditionId) {
    marketCache.set(`market:${market.conditionId}`, market, MARKET_CACHE_TTL);
  }
  return market;
}

export async function getEventById(
  eventId: string,
): Promise<GammaEvent | null> {
  const cached = eventCache.get(`event:${eventId}`);
  if (cached) return cached;

  const url = `${config.POLYMARKET_GAMMA_URL}/events?id=${encodeURIComponent(eventId)}`;
  const response = await fetchWithRetry(url);
  const raw = (await response.json()) as RawApiObject[];
  const [first] = raw;
  if (!first) return null;

  const event = parseEvent(first);
  eventCache.set(`event:${event.id}`, event, MARKET_CACHE_TTL);
  for (const m of event.markets) {
    if (!m.conditionId) continue;
    const withParent = { ...m, events: [event] };
    marketCache.set(`market:${m.conditionId}`, withParent, MARKET_CACHE_TTL);
  }
  return event;
}

export async function getMarketByConditionId(
  conditionId: string,
): Promise<GammaMarket | null> {
  if (!conditionId) return null;
  const base = `${config.POLYMARKET_GAMMA_URL}/markets?condition_ids=${encodeURIComponent(conditionId)}`;
  // Gamma filters to open markets by default — retry with closed=true if empty
  // so the resolver can see resolved markets.
  let response = await fetchWithRetry(base);
  let raw = (await response.json()) as RawApiObject[];
  if (!raw || raw.length === 0) {
    response = await fetchWithRetry(`${base}&closed=true`);
    raw = (await response.json()) as RawApiObject[];
  }
  const [first] = raw ?? [];
  if (!first) return null;

  const market = parseMarket(first);
  if (market.conditionId && market.conditionId !== conditionId) {
    logger.warn(
      `getMarketByConditionId: API returned conditionId ${market.conditionId} for request ${conditionId}`,
    );
    return null;
  }
  marketCache.set(`market:${conditionId}`, market, MARKET_CACHE_TTL);
  return market;
}

// ─── CLOB API ─────────────────────────────────────────────────────────────────

/**
 * Top of book for one CLOB token. Note the CLOB's `side` names the side of the
 * *resting order*, not the side you're taking: `BUY` is the best bid (what you
 * receive selling into the book) and `SELL` is the best ask (what you pay
 * buying from it). `mid` is the average of the two — display only; it is not a
 * price anyone can trade at and is worthless when `spread` is wide.
 */
export interface TokenQuote {
  bid: number | null;
  ask: number | null;
  mid: number | null;
  spread: number | null;
}

export async function getTokenQuote(tokenId: string): Promise<TokenQuote> {
  const cached = quoteCache.get(`quote:${tokenId}`);
  if (cached !== null) return cached;

  const response = await fetchWithRetry(
    `${config.POLYMARKET_CLOB_URL}/prices`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify([
        { token_id: tokenId, side: "BUY" },
        { token_id: tokenId, side: "SELL" },
      ]),
    },
  );
  const data = (await response.json()) as Record<
    string,
    { BUY?: string; SELL?: string } | undefined
  >;
  const sides = data[tokenId] ?? {};
  const bid = numOrNull(sides.BUY);
  const ask = numOrNull(sides.SELL);

  const quote: TokenQuote = {
    bid,
    ask,
    mid: bid !== null && ask !== null ? (bid + ask) / 2 : (bid ?? ask),
    spread: bid !== null && ask !== null ? ask - bid : null,
  };

  quoteCache.set(`quote:${tokenId}`, quote, PRICE_CACHE_TTL);
  if (quote.mid !== null) {
    priceCache.set(`price:${tokenId}`, quote.mid, PRICE_CACHE_TTL);
  }
  return quote;
}

/** Midpoint — for display and charts only. Never price a bet off this. */
export async function getMidpointPrice(tokenId: string): Promise<number> {
  const cached = priceCache.get(`price:${tokenId}`);
  if (cached !== null) return cached;

  const url = `${config.POLYMARKET_CLOB_URL}/midpoint?token_id=${encodeURIComponent(tokenId)}`;
  const response = await fetchWithRetry(url);
  const data = (await response.json()) as { mid: string };
  const price = parseFloat(data.mid);

  priceCache.set(`price:${tokenId}`, price, PRICE_CACHE_TTL);
  return price;
}

export async function getBatchPrices(
  tokenIds: string[],
): Promise<Map<string, number>> {
  const result = new Map<string, number>();
  const uncached: string[] = [];

  for (const id of tokenIds) {
    const cached = priceCache.get(`price:${id}`);
    if (cached !== null) {
      result.set(id, cached);
    } else {
      uncached.push(id);
    }
  }

  if (uncached.length > 0) {
    const url = `${config.POLYMARKET_CLOB_URL}/prices`;
    const payload = uncached.flatMap((id) => [
      { token_id: id, side: "BUY" },
      { token_id: id, side: "SELL" },
    ]);
    const response = await fetchWithRetry(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    const data = (await response.json()) as Record<
      string,
      { BUY?: string; SELL?: string }
    >;

    for (const [tokenId, sides] of Object.entries(data)) {
      const buy = sides.BUY ? parseFloat(sides.BUY) : null;
      const sell = sides.SELL ? parseFloat(sides.SELL) : null;

      let p: number;
      if (buy !== null && sell !== null) {
        p = (buy + sell) / 2;
      } else if (buy !== null) {
        p = buy;
      } else if (sell !== null) {
        p = sell;
      } else {
        continue;
      }

      priceCache.set(`price:${tokenId}`, p, PRICE_CACHE_TTL);
      result.set(tokenId, p);
    }
  }

  return result;
}

export function invalidatePriceCache(tokenId: string) {
  priceCache.delete(`price:${tokenId}`);
  quoteCache.delete(`quote:${tokenId}`);
}

// ─── Short-window markets ─────────────────────────────────────────────────────

/**
 * Recurring series that resolve within hours ("5m", "15m", "hourly", "4h").
 * The outcome is all but settled well before close, so a bettor watching the
 * live price can pick winners. Daily and longer cadences are allowed.
 */
export function isShortWindow(item: { recurrence: string | null }) {
  const r = item.recurrence?.toLowerCase();
  return r === "hourly" || /^\d+\s*(m|min|h)$/.test(r ?? "");
}

export const SHORT_WINDOW_REASON =
  "Short-window markets (resolving within hours) can't be bet on.";

// ─── Book quality ─────────────────────────────────────────────────────────────

export interface TradeabilityCheck {
  tradeable: boolean;
  /** User-facing explanation. Null when tradeable. */
  reason: string | null;
}

/**
 * Cheap pre-check from Gamma's own book stats, used to gate the bet buttons in
 * the UI. `placeBet` re-checks against the live CLOB book, which is the
 * authoritative gate — this one only exists to avoid offering a bet we'd refuse.
 */
export function checkTradeable(gamma: GammaMarket): TradeabilityCheck {
  if (gamma.closed || !gamma.active) {
    return { tradeable: false, reason: "This market is no longer active." };
  }
  if (isShortWindow(gamma)) {
    return { tradeable: false, reason: SHORT_WINDOW_REASON };
  }
  if (gamma.liquidity < config.MIN_MARKET_LIQUIDITY) {
    return {
      tradeable: false,
      reason: `Too illiquid to bet on ($${Math.round(gamma.liquidity)} in the book, minimum $${config.MIN_MARKET_LIQUIDITY}).`,
    };
  }
  if (gamma.spread !== null && gamma.spread > config.MAX_BET_SPREAD) {
    return {
      tradeable: false,
      reason: `The order book is too wide to price a bet (${(gamma.spread * 100).toFixed(0)}¢ spread, maximum ${(config.MAX_BET_SPREAD * 100).toFixed(0)}¢).`,
    };
  }
  return { tradeable: true, reason: null };
}

export async function fetchPriceHistory(
  clobTokenId: string,
  interval: PriceHistoryInterval = "1w",
  fidelity = 60,
): Promise<PricePoint[]> {
  const key = `hist:${clobTokenId}:${interval}:${fidelity}`;
  const cached = historyCache.get(key);
  if (cached) return cached;

  // CLOB /prices-history was retired (410) in favour of the data API's v2.
  const url =
    `${config.POLYMARKET_DATA_URL}/v2/prices-history` +
    `?token_id=${encodeURIComponent(clobTokenId)}` +
    `&interval=${interval}&bucket_seconds=${fidelity * 60}`;
  const response = await fetchWithRetry(url);
  const data = (await response.json()) as {
    data?: Array<{ timestamp: number; price: number }>;
  };
  const points = (data.data ?? []).map((d) => ({ t: d.timestamp, p: d.price }));
  historyCache.set(key, points, HISTORY_CACHE_TTL);
  return points;
}

// ─── Cache lookups ───────────────────────────────────────────────────────────

export function getCachedMarket(conditionId: string): GammaMarket | null {
  return marketCache.get(`market:${conditionId}`);
}

export function getCachedEvent(eventId: string): GammaEvent | null {
  return eventCache.get(`event:${eventId}`);
}
