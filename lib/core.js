/**
 * dsh-meter core — the official DeepSeek rate card, the time-of-use clock, and
 * the pure cost fold.
 *
 * This module is the single source of both halves: the host plugin imports it,
 * and `scripts/build-client.mjs` inlines this exact file into the browser
 * bundle. A price never exists in two places.
 *
 * Money is computed from provider-reported token counts, so it is an estimate
 * of what DeepSeek will bill, not the invoice. The three billed buckets are
 * disjoint by the harness `TokenUsage` convention: `inputTokens` is
 * cache-MISS input (the DeepSeek adapter subtracts hits out of `prompt_tokens`),
 * `cacheReadTokens` is cache-HIT input, and `outputTokens` already contains
 * reasoning tokens.
 */

/* ------------------------------------------------------------------ *
 * PRICING-TABLE-START — verbatim from
 * https://api-docs.deepseek.com/quick_start/pricing (re-checked 2026-09-18),
 * written by `scripts/apply-pricing.mjs`, not by hand.
 * Units: currency per 1M tokens. USD is the international platform's table
 * and CNY the mainland platform's — they are separate published tables, not
 * an exchange-rate conversion of each other.
 *
 * The switchover has happened: upstream now publishes only the off-peak and
 * peak rows, in both locales. `flat` is kept because the ledger reprices
 * history — a session logged before the switchover must still cost what it
 * actually cost — and `tariffAt` will never return it for a new request.
 * Confirmed against a real bill, not just the page: 188,542 cache-miss
 * tokens on pro, off-peak, settled at ¥0.84 — ¥4.46/1M against the
 * published 4.5, where the flat card would have made it 3.0.
 * ------------------------------------------------------------------ */

/** Time-of-use billing began at 16:00 UTC on 2026-08-16 (00:00 Beijing, Aug 17). Before it, one flat rate applied all day. */
export const TIME_OF_USE_FROM = Date.UTC(2026, 7, 16, 16, 0, 0)

/**
 * Weekends became off-peak all day at 16:00 UTC on 2026-08-22 (00:00 Beijing,
 * Sun Aug 23). DeepSeek announced it only in the pricing-page footnote, for
 * the few days before it took effect, and the live page now carries only the
 * settled rule — so the announcement itself survives at
 * https://web.archive.org/web/20260822141620/https://api-docs.deepseek.com/quick_start/pricing/
 *
 *   "Effective 00:00 (Beijing Time) on Sunday, August 23, 2026, we will adjust
 *    our peak/off-peak billing rules, with off-peak rates applying throughout
 *    the day on weekends (Saturdays and Sundays, Beijing Time)."
 *
 * The date is a boundary and not just trivia: a ledger reprices history, and
 * a session dispatched in a peak window on Sun Aug 17 or Sat Aug 22 genuinely
 * did bill at peak. Applying the weekend rule to those would refund money the
 * account never got back, the same way `TIME_OF_USE_FROM` keeps the flat card
 * from leaking forward.
 */
export const WEEKEND_OFFPEAK_FROM = Date.UTC(2026, 7, 22, 16, 0, 0)

/**
 * Chinese public holidays bill off-peak all day. Like the weekend rule, this
 * arrived as a pricing-page footnote only, with no changelog entry and no
 * release note:
 *
 *   "Peak hours are 01:00 - 04:00 and 06:00 - 10:00 UTC, Monday through
 *    Friday, excluding Chinese public holidays. All other hours are off-peak,
 *    including weekends and Chinese public holidays in full."
 *   「北京时间周一至周五（不含中国法定节假日）9:00 - 12:00、14:00 - 18:00 为高峰
 *    时段；其余时段，包括周末及中国法定节假日全天均为空闲时段。」
 *
 * No effective date was published. Our daily pricing check read the old
 * footnote at 2026-09-18T08:17Z and failed on this one at 2026-09-19T08:05Z.
 * That is why there is no `..._FROM` boundary here: the first holiday under
 * the rule, Mid-Autumn on Fri 2026-09-25, came after the page changed, and
 * every earlier 2026 holiday predates time-of-use billing itself.
 *
 * The dates are the State Council's — 2026 from 国办发明电〔2025〕7号
 * (https://www.gov.cn/zhengce/content/202511/content_7047090.htm), 2027 from
 * 国办发明电〔2026〕10号 (https://www.gov.cn/zhengce/content/202611/content_7085101.htm,
 * 2026-11-05) — copied as the whole 放假 period of each festival, first day
 * to last, Beijing dates.
 * Two readings the footnote leaves open, decided here for the bill to settle:
 *
 * - 法定节假日 is read as the whole announced period (National Day is
 *   Oct 1-7), not only the statutory days inside it (Oct 1-3). The Tuesday
 *   peak bill probe on 2026-10-06 lands on a day the two readings disagree on.
 * - 调休 make-up working days (Sun 09-20, Sat 10-10) stay off-peak: the page
 *   defines peak as Monday to Friday and puts every weekend off-peak.
 *
 * The State Council publishes each year's calendar late in the year before.
 * Past `CN_HOLIDAYS_THROUGH` the meter has no calendar and bills a holiday
 * weekday at peak, so `verify-pricing` raises the alarm before that date.
 */
export const CN_HOLIDAY_PERIODS = [
  ['2026-01-01', '2026-01-03'],   // 元旦
  ['2026-02-15', '2026-02-23'],   // 春节
  ['2026-04-04', '2026-04-06'],   // 清明节
  ['2026-05-01', '2026-05-05'],   // 劳动节
  ['2026-06-19', '2026-06-21'],   // 端午节
  ['2026-09-25', '2026-09-27'],   // 中秋节
  ['2026-10-01', '2026-10-07'],   // 国庆节
  ['2027-01-01', '2027-01-03'],   // 元旦
  ['2027-02-05', '2027-02-13'],   // 春节
  ['2027-04-03', '2027-04-05'],   // 清明节
  ['2027-05-01', '2027-05-05'],   // 劳动节
  ['2027-06-09', '2027-06-09'],   // 端午节
  ['2027-09-15', '2027-09-15'],   // 中秋节
  ['2027-10-01', '2027-10-07'],   // 国庆节
]

/** The last Beijing date `CN_HOLIDAY_PERIODS` covers. */
export const CN_HOLIDAYS_THROUGH = '2027-12-31'

/**
 * Beijing is UTC+8 with no daylight saving since 1991, so the vendor's clock
 * is a fixed shift and needs no timezone database.
 */
export const BEIJING_OFFSET_MS = 8 * 3_600_000

/**
 * Peak windows as `[startHourUtc, endHourUtc)` pairs — 01:00-04:00 and
 * 06:00-10:00 UTC (09:00-12:00 and 14:00-18:00 Beijing). Every other hour is
 * off-peak, including the two-hour 04:00-06:00 gap between the windows.
 */
export const PEAK_WINDOWS_UTC = [[1, 4], [6, 10]]

/**
 * The same windows on the vendor's clock — 09:00-12:00 and 14:00-18:00
 * Beijing, exactly as the Chinese page states them. Derived, never typed, so
 * the two published forms cannot drift apart in this file.
 *
 * Both windows sit inside one Beijing calendar day (they close at 18:00, well
 * before midnight), which is the property that lets a single weekday label
 * cover a whole window.
 */
export const PEAK_WINDOWS_BEIJING = PEAK_WINDOWS_UTC.map(
  ([start, end]) => [(start + 8) % 24, (end + 8) % 24])

/**
 * Published rates per 1M tokens, by model, tariff, and currency.
 * `hit` = cache-hit input, `miss` = cache-miss input, `out` = output.
 */
export const RATES = {
  'deepseek-flash': {
    offpeak: { usd: { hit: 0.003, miss: 0.15, out: 0.6 }, cny: { hit: 0.02, miss: 1, out: 4 } },
    peak: { usd: { hit: 0.006, miss: 0.3, out: 1.2 }, cny: { hit: 0.04, miss: 2, out: 8 } },
  },
  'deepseek-v4-pro': {
    flat: { usd: { hit: 0.003625, miss: 0.435, out: 0.87 }, cny: { hit: 0.025, miss: 3, out: 6 } },
    offpeak: { usd: { hit: 0.022, miss: 0.66, out: 1.98 }, cny: { hit: 0.15, miss: 4.5, out: 13.5 } },
    peak: { usd: { hit: 0.044, miss: 1.32, out: 3.96 }, cny: { hit: 0.3, miss: 9, out: 27 } },
  },
}
/* PRICING-TABLE-END */

/**
 * DeepSeek-V4.1-Flash replaced V4 Flash and V4 Flash Vision Exp on 2026-09-10
 * and took the model name `deepseek-flash`. The old names still answer, but
 * the models behind them are gone: "their requests are served by the
 * DeepSeek-V4.1-Flash model and billed at the Flash price" (pricing page,
 * footnote 1; changelog 2026-09-10). The same release cut the Flash price.
 *
 * Published, in the release note rather than the changelog: "New pricing
 * takes effect at 04:00 UTC on Sept 10, 2026" (news260910; "2026 年 9 月 10
 * 日 12:00 开始生效" in the Chinese one). A bill probe at 2026-09-11T17:03Z
 * settled on the new card to the cent (¥0.58 billed, ¥0.583 new, ¥0.749 old).
 *
 * Two earlier guesses, both wrong and both kept here as the lesson: 0.5.0
 * took 00:00 Beijing from the pattern of earlier price changes, and 0.5.1
 * took 11:00 UTC from when our docs mirror first SAW the new pricing page.
 * The page lagged the bill by hours. Read the vendor's announcement before
 * inferring anything from its reference pages.
 */
export const V41_FLASH_FROM = Date.UTC(2026, 8, 10, 4, 0, 0)

/**
 * Retired model ids: the rates they billed at while they existed, and the
 * model that serves and bills them since. Kept out of `RATES` because `RATES`
 * is the live card — the UI's rate table, the site and the feed all list it —
 * and a legacy name is not something anyone can buy at its old price.
 */
export const RETIRED = {
  'deepseek-v4-flash': {
    servedBy: 'deepseek-flash',
    from: V41_FLASH_FROM,
    rates: {
      flat: { usd: { hit: 0.0028, miss: 0.14, out: 0.28 }, cny: { hit: 0.02, miss: 1, out: 2 } },
      offpeak: { usd: { hit: 0.007, miss: 0.22, out: 0.66 }, cny: { hit: 0.05, miss: 1.5, out: 4.5 } },
      peak: { usd: { hit: 0.014, miss: 0.44, out: 1.32 }, cny: { hit: 0.1, miss: 3, out: 9 } },
    },
  },
  'deepseek-v4-flash-vision-exp': {
    servedBy: 'deepseek-flash',
    from: V41_FLASH_FROM,
    rates: {
      offpeak: { usd: { hit: 0.007, miss: 0.22, out: 0.66 }, cny: { hit: 0.05, miss: 1.5, out: 4.5 } },
      peak: { usd: { hit: 0.014, miss: 0.44, out: 1.32 }, cny: { hit: 0.1, miss: 3, out: 9 } },
    },
  },
}

/**
 * Web search and fetch bill per request, not per token: "Search and Fetch are
 * standalone APIs billed per request", $0.75 per 1,000 successful requests
 * each on the international page and 5元 on the mainland one (both pricing
 * pages, re-checked 2026-10-17). Only a success bills: "A request is billable
 * only when it returns HTTP 200 and produces a result ... Failed requests,
 * empty search results, and timeouts are not billed"
 * (https://api-docs.deepseek.com/guides/search, Billing).
 *
 * Kept out of the PRICING-TABLE block, which `scripts/apply-pricing.mjs`
 * regenerates from the token table alone; `scripts/verify-pricing.mjs` checks
 * these against the pages' own Search & Fetch table every day.
 */
export const REQUEST_RATES = {
  search: { usd: 0.75, cny: 5 },
  fetch: { usd: 0.75, cny: 5 },
}

/** `REQUEST_RATES` are quoted per this many successful requests. */
export const REQUEST_RATE_UNIT = 1000

/**
 * dsh's own searches already go through those APIs, and they are free until
 * 16:00 UTC on 2026-10-31 — 00:00 Beijing, November 1. The pricing note:
 *
 *   "when you use the DeepSeek API through DeepSeek Harness, Claude Code, or
 *    Codex, server-side tool calls already hit the Search and Fetch APIs.
 *    These calls are currently free of charge; per-request billing starts at
 *    00:00 Beijing time on November 1, 2026."
 *   「这部分 Search/Fetch 接口调用目前未计费，并将于北京时间 2026 年 11 月 1 日
 *    00:00 起按次收取调用费用。」
 *
 * A boundary like `TIME_OF_USE_FROM`, and kept for the same reason: a search
 * dispatched before it bills nothing, and the card shows what those free ones
 * would cost once it passes.
 */
export const SEARCH_FETCH_FROM = Date.UTC(2026, 9, 31, 16, 0, 0)

/**
 * And free again from 04:00 UTC on 2026-11-18 — 12:00 Beijing. The pricing
 * page, both locales, since that change:
 *
 *   "Starting 12:00 on November 18, 2026 (Beijing Time, UTC+8), the
 *    server-side search and web fetch tool calls triggered when calling the
 *    model are no longer billed; the results they return are appended to the
 *    model context and billed as model token usage."
 *   「自北京时间 2026 年 11 月 18 日 12:00 起，调用模型时触发的服务端搜索、网页
 *    抓取，其工具调用本身不再计费」
 *
 * The search guide names dsh's default, "Web search provider" set to DeepSeek
 * server-side search or Auto, as one of those; that is the request
 * `foldSearch` counts. Only the opt-in DeepSeek Search API provider still
 * bills per request, and the log cannot see it (below). So a search bills
 * only inside [`SEARCH_FETCH_FROM`, `SEARCH_FREE_FROM`).
 */
export const SEARCH_FREE_FROM = Date.UTC(2026, 10, 18, 4, 0, 0)

/**
 * Whether DeepSeek billed a model-run search dispatched at this instant.
 * @param {number} time - epoch ms of the dispatch.
 * @returns {boolean}
 */
export const searchBilledAt = (time) => time >= SEARCH_FETCH_FROM && time < SEARCH_FREE_FROM

/**
 * The `max_uses` dsh sends when the event does not say: `DEEPSEEK_DEFAULT_MAX_USES`
 * in packages/web/web-search-deepseek/src/provider.ts:46, at both
 * dsh-v0.2.0-rc.2 and dsh-v0.2.1-rc.2.
 */
export const SEARCH_MAX_USES_DEFAULT = 5

/**
 * The model a request was billed as, at the instant it was dispatched.
 *
 * Not the name the harness sent and not the name the API echoed back — both
 * say `deepseek-v4-flash` for a request V4.1 Flash answered and billed. The
 * bill follows the model that served it, so the ledger does too; before the
 * retirement the old name was the old model, and history keeps its old price.
 * @param {string} model - the model id on the request or the response.
 * @param {number} epochMs - dispatch time.
 * @returns {string} the id whose rates this request billed at.
 */
export function billedModel(model, epochMs) {
  const retired = RETIRED[model]
  return retired !== undefined && epochMs >= retired.from ? retired.servedBy : model
}

/**
 * One rate row, live or retired.
 * @param {string} model
 * @param {string} tariff
 * @param {string} currency
 * @returns {{hit: number, miss: number, out: number} | undefined}
 */
export const rateOf = (model, tariff, currency) =>
  (RATES[model] ?? RETIRED[model]?.rates)?.[tariff]?.[currency]

/** Tariffs in display order; `flat` is the retired pre-time-of-use single rate. */
export const TARIFFS = ['flat', 'offpeak', 'peak']

/**
 * How many cache misses one cache hit costs, on the live card — the smallest
 * such ratio across every model, tariff, and currency still billed, rounded
 * down so the claim is never larger than the cheapest row supports.
 *
 * Derived rather than typed: the flat card discounted a hit 50x on flash and
 * 120x on pro, time-of-use discounts it 30x, and a hardcoded number in a UI
 * string is a claim nothing fails when it stops being true. `tests/tariff`
 * pins it to the table.
 */
export const CACHE_DISCOUNT = Math.floor(
  Math.min(...Object.values(RATES).flatMap((byTariff) =>
    TARIFFS.filter((tariff) => tariff !== 'flat').flatMap((tariff) =>
      Object.values(byTariff[tariff]).map((rate) => rate.miss / rate.hit)))),
)

/**
 * The same ratio for the models one session actually billed, so the cache
 * tip speaks about the model in front of the user. On the live card Flash
 * discounts a hit 50x and Pro 30x; quoting the card-wide 30 to a Flash
 * session understated the payoff by 40%.
 * @param {string[]} models - billed model ids.
 * @returns {number} the smallest live discount among them, or CACHE_DISCOUNT when none is on the live card.
 */
export function cacheDiscountOf(models) {
  const ratios = models.filter(model => RATES[model] !== undefined).flatMap(model =>
    TARIFFS.filter(tariff => tariff !== 'flat' && RATES[model][tariff] !== undefined).flatMap(tariff =>
      Object.values(RATES[model][tariff]).map(rate => rate.miss / rate.hit)))
  return ratios.length === 0 ? CACHE_DISCOUNT : Math.floor(Math.min(...ratios))
}

/** Currency symbols for the two published tables. */
export const CURRENCY_SYMBOL = { usd: '$', cny: '¥' }

/**
 * The instant re-read on the vendor's clock. Returned as a `Date` whose UTC
 * accessors give Beijing wall-clock fields, which is the only reason
 * `getUTCDay`/`getUTCHours` are the right readers below.
 * @param {number} epochMs
 * @returns {Date} a Date shifted so its UTC fields are Beijing fields.
 */
export const beijingClock = epochMs => new Date(epochMs + BEIJING_OFFSET_MS)

/**
 * Whether an instant falls on a Saturday or Sunday *in Beijing* — the vendor
 * wrote the rule as "Saturdays and Sundays, Beijing Time", so the weekend
 * turns over at 16:00 UTC, not at midnight UTC.
 * @param {number} epochMs
 * @returns {boolean}
 */
export function isBeijingWeekend(epochMs) {
  const weekday = beijingClock(epochMs).getUTCDay()   // 0 = Sunday, 6 = Saturday
  return weekday === 0 || weekday === 6
}

/**
 * Whether an instant falls inside a Chinese public holiday *in Beijing*, so a
 * holiday turns over at 16:00 UTC the same way the weekend does.
 * @param {number} epochMs
 * @returns {boolean}
 */
export function isCnHoliday(epochMs) {
  const date = beijingClock(epochMs).toISOString().slice(0, 10)
  return CN_HOLIDAY_PERIODS.some(([first, last]) => date >= first && date <= last)
}

/**
 * The tariff a request dispatched at `epochMs` is billed under.
 * @param {number} epochMs - request dispatch time.
 * @returns {'flat'|'peak'|'offpeak'} the tariff in force at that instant.
 */
export function tariffAt(epochMs) {
  if (epochMs < TIME_OF_USE_FROM) return 'flat'
  if (epochMs >= WEEKEND_OFFPEAK_FROM && isBeijingWeekend(epochMs)) return 'offpeak'
  if (isCnHoliday(epochMs)) return 'offpeak'
  const hour = new Date(epochMs).getUTCHours()
  for (const [start, end] of PEAK_WINDOWS_UTC) if (hour >= start && hour < end) return 'peak'
  return 'offpeak'
}

/**
 * When the tariff next changes, and to what. Before the switchover the answer
 * is the switchover itself — that is the next change a user can act on.
 * @param {number} epochMs - the instant to look forward from.
 * @returns {{ tariff: string, next: string, at: number }} current tariff, the one that follows, and when it starts.
 */
export function nextTariffChange(epochMs) {
  const tariff = tariffAt(epochMs)
  if (epochMs < TIME_OF_USE_FROM) {
    return { tariff, next: tariffAt(TIME_OF_USE_FROM), at: TIME_OF_USE_FROM }
  }
  const hourMs = 3_600_000
  /* Every boundary this schedule has — a peak window edge, the weekend and
   * holiday turnover at 16:00 UTC, and the two policy start dates — lands on
   * a UTC hour, so walking hours finds the next change exactly and stays
   * correct when a window moves. Holidays set the horizon: an off-peak run
   * spans the weekends on either side of a holiday, and Spring Festival can
   * run past ten days: 2026's would have been off-peak from Fri Feb 13
   * 10:00 UTC to Tue Feb 24 01:00 UTC, 255 hours, had time-of-use existed
   * then. Three weeks means the loop cannot fall out on any calendar the
   * State Council has published. */
  const HORIZON_HOURS = 21 * 24
  let at = Math.floor(epochMs / hourMs) * hourMs + hourMs
  for (let step = 0; step < HORIZON_HOURS; step++, at += hourMs) {
    const next = tariffAt(at)
    if (next !== tariff) return { tariff, next, at }
  }
  /* Unreachable while any peak window exists. If the card ever goes
   * single-tariff, say so rather than reporting a change that never comes. */
  return { tariff, next: tariff, at: null }
}

/**
 * An instant whose Beijing fields are Monday 00:00 — the origin the weekly
 * grid is measured from. It sits after `WEEKEND_OFFPEAK_FROM` on purpose: the
 * grid describes the policy in force now, not the one that has been retired.
 */
const WEEK_ORIGIN = Date.UTC(2026, 7, 23, 16, 0, 0)   // Beijing Mon 2026-08-24 00:00

/**
 * The published schedule itself, as a week: 7 days x 24 hours labelled peak or
 * off-peak, for the clock strip.
 *
 * Indexed `[beijingWeekday][beijingHour]`, both on the vendor's clock — 0 is
 * Sunday, matching `Date.prototype.getUTCDay`. One clock throughout is the
 * point: the weekend turns over at 16:00 UTC while the peak windows are
 * written in UTC hours, so a grid mixing the two is ambiguous for eight hours
 * of every day. Read on Beijing fields, every row is a real Beijing day.
 *
 * Derived from `tariffAt` rather than from the windows directly, so the strip
 * a reader sees and the number they are billed can never disagree.
 *
 * @returns {string[][]} 7 rows of 24 tariff names.
 */
export function tariffSchedule() {
  const hourMs = 3_600_000
  return Array.from({ length: 7 }, (_, weekday) => {
    const dayStart = WEEK_ORIGIN + ((weekday - 1 + 7) % 7) * 24 * hourMs
    return Array.from({ length: 24 }, (_, hour) => tariffAt(dayStart + hour * hourMs))
  })
}

/** Local midnight of the day an instant falls in. */
export function localMidnight(epochMs) {
  const date = new Date(epochMs)
  date.setHours(0, 0, 0, 0)
  return date.getTime()
}

/**
 * The tariff of each local hour in a run of days, read at the midpoint of every
 * hour so a half-hour timezone still lands inside the right window.
 *
 * Each cell asks `tariffAt` for that exact instant rather than indexing the
 * published schedule. The schedule grew a day axis when weekends went off-peak
 * — it is a 7x24 grid on Beijing fields now — and the old reading indexed it by
 * UTC hour, which silently yielded a row object or `undefined` for every cell,
 * so no cell ever compared equal to `'peak'` and the strip drew a flat
 * off-peak day forever. Asking the same function that prices the request cannot
 * drift from it, and there is no index to mistranslate.
 *
 * @param {number} from - local midnight of the first day.
 * @param {number} days - how many days to lay out.
 * @returns {string[][]} one row of 24 tariff names per day.
 */
export function localTariffDays(from, days) {
  return Array.from({ length: days }, (_unused, day) =>
    Array.from({ length: 24 }, (_cell, hour) =>
      tariffAt(from + ((day * 24) + hour + 0.5) * 3_600_000)))
}

/** Local midnight of Monday in the week an instant falls in. */
export function localWeekStart(epochMs) {
  const date = new Date(localMidnight(epochMs))
  date.setDate(date.getDate() - ((date.getDay() + 6) % 7))
  return date.getTime()
}

/**
 * How the current schedule spells its peak hours, for prose that must not
 * outlive it: "01:00-04:00 and 06:00-10:00 UTC, Monday to Friday, except
 * Chinese public holidays".
 *
 * Read off PEAK_WINDOWS_UTC and tariffSchedule rather than typed, because a
 * sentence that names a fact the table also holds is a sentence that drifts —
 * this repo has already shipped a peak-hours claim that survived the weekend
 * rule by three days, in a sibling project, for exactly that reason.
 */
export function peakHoursPhrase() {
  const pad = h => String(h).padStart(2, '0')
  const windows = PEAK_WINDOWS_UTC.map(([a, b]) => `${pad(a)}:00-${pad(b)}:00`).join(' and ')
  const grid = tariffSchedule()
  const peakDays = grid.filter(day => day.includes('peak')).length
  const days = peakDays === 7 ? 'every day' : peakDays === 5 ? 'Monday to Friday' : `${peakDays} days a week`
  const holidays = CN_HOLIDAY_PERIODS.length > 0 ? ', except Chinese public holidays' : ''
  return `${windows} UTC, ${days}${holidays}`
}

/**
 * The built-in peak-window nudge, used when saving mode is on and the user has
 * not written their own. Static within a tariff window on purpose: the
 * assembled prompt must be byte-identical inside one, or every request after a
 * minute rolls the session's cache prefix — a countdown in here would cost far
 * more in cache misses than the sentence saves. The hours come from the
 * schedule, so they cannot outlive it.
 */
export const DEFAULT_PEAK_PROMPT = `Saving mode is on, and DeepSeek is in a peak pricing window right now (${peakHoursPhrase()}): every token bills at twice the off-peak rate, and output is the most expensive bucket. Be economical: answer concisely, prefer context you already have over new tool calls, and avoid long outputs, oversized diffs, and speculative searches. If a task is expensive and can wait, say so and offer to run it after the window closes.`

/**
 * The system-prompt contribution under saving mode: the configured text for
 * the tariff running at `now`, or '' for silence. Empty sections render to
 * nothing, so the meter costs zero prompt tokens outside a window it speaks
 * in. The tariff comes from the same clock the billing fold uses, so the
 * nudge and the bill never disagree about which side of a boundary the next
 * request lands on.
 * @param {number} now - assembly time, in epoch milliseconds.
 * @param {{mode?: boolean, peak?: string, offpeak?: string}} saving - the plugin's saving-mode config.
 * @returns {string} the section text for this assembly, '' when silent.
 */
export function tariffPrompt(now, saving = {}) {
  if (saving.mode !== true) return ''
  const tariff = tariffAt(now)
  if (tariff === 'flat') return ''
  if (tariff === 'peak') return saving.peak ?? DEFAULT_PEAK_PROMPT
  return saving.offpeak ?? ''
}

/** Whether a model id has a published rate, live or retired. */
export const isPriced = model => Object.prototype.hasOwnProperty.call(RATES, model)
  || Object.prototype.hasOwnProperty.call(RETIRED, model)

/**
 * Cost of one token bucket set under one tariff.
 * @param {{miss: number, hit: number, out: number}} tokens - billed token counts.
 * @param {string} model - provider model id.
 * @param {string} tariff - tariff key.
 * @param {string} currency - `usd` or `cny`.
 * @returns {number} cost in the currency's units, 0 for an unpriced model.
 */
export function costOf(tokens, model, tariff, currency) {
  const split = bucketCostOf(tokens, model, tariff, currency)
  return split.miss + split.hit + split.out
}

/**
 * The same cost, kept split by billed bucket — what the breakdown rows show.
 * @param {{miss: number, hit: number, out: number}} tokens - billed token counts.
 * @param {string} model - provider model id.
 * @param {string} tariff - tariff key.
 * @param {string} currency - `usd` or `cny`.
 * @returns {{miss: number, hit: number, out: number}} cost per bucket, all zero for an unpriced model.
 */
export function bucketCostOf(tokens, model, tariff, currency) {
  const rate = rateOf(model, tariff, currency)
  if (rate === undefined) return { miss: 0, hit: 0, out: 0 }
  return {
    miss: (tokens.miss * rate.miss) / 1_000_000,
    hit: (tokens.hit * rate.hit) / 1_000_000,
    out: (tokens.out * rate.out) / 1_000_000,
  }
}

/* ------------------------------------------------------------------ *
 * The fold: session log -> billed token buckets.
 * ------------------------------------------------------------------ */

const zero = () => ({ miss: 0, hit: 0, out: 0, requests: 0 })

const add = (target, sample, requests) => ({
  miss: target.miss + sample.miss,
  hit: target.hit + sample.hit,
  out: target.out + sample.out,
  requests: target.requests + requests,
})

/**
 * The three billed buckets of one usage report. A `cacheWriteTokens` count
 * (never reported by the DeepSeek adapter, possible from another) joins the
 * cache-miss bucket: DeepSeek publishes no separate write price and bills a
 * first-time prompt at the miss rate.
 * @param {object} usage - harness `TokenUsage`.
 * @returns {{miss: number, hit: number, out: number}} billed token counts.
 */
export function billedTokens(usage) {
  const number = value => (typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0)
  return {
    miss: number(usage.inputTokens) + number(usage.cacheWriteTokens),
    hit: number(usage.cacheReadTokens),
    out: number(usage.outputTokens),
  }
}

/**
 * Web searches, read from the log as dsh writes it at dsh-v0.2.0-rc.2 and
 * dsh-v0.2.1-rc.2 (paths under packages/, lines at dsh-v0.2.1-rc.2):
 *
 * - The shipped search provider, `searchProvider: deepseek-official`
 *   (bundle/base/cordis.patch.yml:470 at rc.2, :475 at 0.2.0-rc.2), answers
 *   each `web_search` query with one auxiliary Messages request carrying the
 *   native `web_search` server tool, `max_uses` 5
 *   (web/web-search-deepseek/src/provider.ts:228-237). Immediately before
 *   dispatch it appends `web/deepseek-search-llm-request` — endpoint and exact
 *   body — to the session that called it (web/web-search-deepseek/src/
 *   index.ts:130-135). That event is what is counted here, one per query:
 *   `web_search` takes up to four per call and sends each distinct one
 *   (web/tool-web/src/search.ts:22, :50).
 * - How many searches each request ran, and whether they found anything, is
 *   not in the log. The provider maps the response's content blocks and
 *   discards the rest, usage included (provider.ts:157-186), and a failed
 *   query fails its whole tool call while siblings may already have
 *   succeeded (search.ts:244-254). So a request is counted at the most it
 *   can bill — `max_uses` searches — and the money is a ceiling, never an
 *   estimate. The auxiliary request's own tokens are not logged either.
 * - The opt-in Search and Fetch API providers (`deepseek-search-api`,
 *   `deepseek-fetch-api`, dsh 0.2.1 and later; web/web-deepseek-api) record
 *   nothing, and the `tool/result` they produce is the same shape Exa,
 *   Perplexity, or the anonymous HTTP fetch writes. The log cannot say which
 *   provider served a call, so those are not counted at all. The shipped
 *   fetch provider, `http`, is not DeepSeek's and bills nothing.
 *
 * Only requests to a deepseek.com host count: `DEEPSEEK_SEARCH_BASE_URL` can
 * point the search at a relay, and a relay's bill is not DeepSeek's.
 */
const zeroSearch = () => ({ requests: 0, upTo: 0 })

/** Search ledger for an empty log: requests dispatched before billing began, and after. */
const emptySearch = () => ({ free: zeroSearch(), billed: zeroSearch() })

/**
 * Whether an auxiliary search was sent to DeepSeek itself.
 * @param {unknown} endpoint - the event's resolved Messages endpoint.
 * @returns {boolean}
 */
const isDeepSeekEndpoint = (endpoint) => {
  if (typeof endpoint !== 'string') return false
  try {
    const { hostname } = new URL(endpoint)
    return hostname === 'deepseek.com' || hostname.endsWith('.deepseek.com')
  } catch {
    return false
  }
}

/**
 * Fold one `web/deepseek-search-llm-request` into the search ledger.
 * @param {object} state - state covering all prior events.
 * @param {object} event - the request event.
 * @returns {object} next state, or the same reference for a search that did not go to DeepSeek.
 */
function foldSearch(state, event) {
  if (!isDeepSeekEndpoint(event.data?.endpoint)) return state
  const tool = (event.data.body?.tools ?? []).find(entry => entry?.name === 'web_search')
  const upTo = Number.isInteger(tool?.max_uses) && tool.max_uses > 0 ? tool.max_uses : SEARCH_MAX_USES_DEFAULT
  const period = searchBilledAt(event.time) ? 'billed' : 'free'
  const search = state.search ?? emptySearch()
  const held = search[period]
  return { ...state, search: { ...search, [period]: { requests: held.requests + 1, upTo: held.upTo + upTo } } }
}

/** Initial fold state for an empty log. */
export const init = () => ({ bills: {}, last: null, step: null, route: null, firstAt: null, lastAt: null, search: emptySearch() })

/**
 * The usage a chunk, a finalized assistant message, or a failed attempt
 * reports, if any.
 *
 * dsh 0.1.5 (session log v3) dropped `assistant/chunk`. An attempt that
 * committed no message — retried, cancelled, errored — is now one
 * `assistant/attempt` event with its raw stream embedded, so a usage report
 * the provider sent before the attempt failed sits in `stream` as a raw
 * `chunk` record. Reading only `assistant/message` would bill the retry and
 * drop the request it replaced, which DeepSeek charged for all the same.
 */
const usageOf = (event) => {
  if (event.type === 'assistant/chunk' && event.data.chunk.type === 'usage') return event.data.chunk.usage
  if (event.type === 'assistant/message') return event.data.usage
  if (event.type === 'assistant/attempt') {
    const reports = (event.data.stream ?? []).filter(record => record.type === 'chunk' && record.chunk?.type === 'usage')
    return reports.length === 0 ? undefined : reports[reports.length - 1].chunk.usage
  }
  return undefined
}

/** Bill key: one bucket per (tariff, model) pair. */
const billKey = (tariff, model) => `${tariff}\u0000${model}`

/**
 * Fold one committed session event into the billing state.
 *
 * A step reports usage twice — an early `assistant/chunk` that survives a later
 * request failure, then the finalized `assistant/message` — so a repeated
 * report for the same (turn, step) REPLACES its predecessor rather than adding
 * to it, including when the message's own model differs from the request
 * header that preceded it. An `assistant/attempt` is the opposite case: a
 * whole request that failed, then was retried, so it adds and nothing that
 * follows may replace it.
 * @param {object} state - state covering all prior events.
 * @param {object} event - the next committed session event.
 * @returns {object} next state, or the same reference when the event is not ours.
 */
export function foldEvent(state, event) {
  if (event.type === 'step/start') {
    return { ...state, step: { turn: event.data.turn, step: event.data.step, time: event.time } }
  }
  if (event.type === 'request/context') {
    const route = { model: event.data.model, provider: event.data.provider }
    if (state.route !== null && state.route.model === route.model && state.route.provider === route.provider) return state
    return { ...state, route }
  }
  if (event.type === 'request/header') {
    const model = event.data.header.config?.model
    if (typeof model !== 'string' || model === '') return state
    const route = { model, provider: event.data.header.config?.provider ?? state.route?.provider ?? '' }
    if (state.route !== null && state.route.model === route.model && state.route.provider === route.provider) return state
    return { ...state, route }
  }
  if (event.type === 'web/deepseek-search-llm-request') return foldSearch(state, event)

  const usage = usageOf(event)
  if (usage === undefined) return state

  const { turn, step } = event.data
  // The message carries the model that actually answered; a chunk-only report
  // (a step whose request later failed) falls back to the last routed model.
  const source = event.type === 'assistant/message' ? event.data.message?.source : undefined
  const named = source?.kind === 'model' && typeof source.model === 'string' && source.model !== ''
    ? source.model
    : state.route?.model
  if (typeof named !== 'string' || named === '') return state

  // Dispatch time decides the tariff, not the time the answer finished: a
  // request sent one minute before the peak window opens is billed off-peak.
  const dispatchedAt = state.step !== null && state.step.turn === turn && state.step.step === step
    ? state.step.time
    : event.time
  const tariff = tariffAt(dispatchedAt)
  // The same instant decides WHICH model billed it: a legacy name sent after
  // its model retired is served, and charged, as its successor.
  const model = billedModel(named, dispatchedAt)
  const sample = billedTokens(usage)
  const previous = state.last !== null && state.last.turn === turn && state.last.step === step ? state.last : null
  if (previous !== null
    && previous.key === billKey(tariff, model)
    && previous.sample.miss === sample.miss
    && previous.sample.hit === sample.hit
    && previous.sample.out === sample.out) {
    return state
  }

  const bills = { ...state.bills }
  if (previous !== null) {
    const held = bills[previous.key] ?? zero()
    bills[previous.key] = add(held, { miss: -previous.sample.miss, hit: -previous.sample.hit, out: -previous.sample.out }, -1)
  }
  const key = billKey(tariff, model)
  bills[key] = add(bills[key] ?? zero(), sample, 1)

  return {
    ...state,
    bills,
    last: event.type === 'assistant/attempt' ? null : { turn, step, key, sample },
    firstAt: state.firstAt ?? dispatchedAt,
    lastAt: dispatchedAt,
  }
}

/** The two published rate cards; both are always computed. */
export const CURRENCIES = ['usd', 'cny']

/**
 * Price one currency's whole ledger.
 * @param {object} bills - the fold's per-(tariff, model) token buckets.
 * @param {string} currency - `usd` or `cny`.
 * @returns {object} every money figure for that rate card.
 */
function priceIn(bills, currency) {
  const byBucket = { miss: 0, hit: 0, out: 0 }
  const byTariff = { flat: 0, offpeak: 0, peak: 0 }
  const counterfactual = { flat: 0, offpeak: 0, peak: 0, noCache: 0 }
  const models = {}
  let cost = 0

  for (const [key, tokens] of Object.entries(bills)) {
    if (tokens.requests === 0 && tokens.miss === 0 && tokens.hit === 0 && tokens.out === 0) continue
    const cut = key.indexOf('\u0000')
    const tariff = key.slice(0, cut)
    const model = key.slice(cut + 1)
    const split = bucketCostOf(tokens, model, tariff, currency)
    byBucket.miss += split.miss
    byBucket.hit += split.hit
    byBucket.out += split.out
    const billed = split.miss + split.hit + split.out
    models[model] = (models[model] ?? 0) + billed
    cost += billed
    byTariff[tariff] += billed
    for (const alternative of TARIFFS) counterfactual[alternative] += costOf(tokens, model, alternative, currency)
    // Every cache hit repriced as a miss: what the reuse was worth.
    counterfactual.noCache += costOf({ miss: tokens.miss + tokens.hit, hit: 0, out: tokens.out }, model, tariff, currency)
  }

  return {
    cost: round(cost),
    byBucket: { miss: round(byBucket.miss), hit: round(byBucket.hit), out: round(byBucket.out) },
    byTariff: { flat: round(byTariff.flat), offpeak: round(byTariff.offpeak), peak: round(byTariff.peak) },
    counterfactual: {
      flat: round(counterfactual.flat),
      offpeak: round(counterfactual.offpeak),
      peak: round(counterfactual.peak),
      noCache: round(counterfactual.noCache),
    },
    modelCost: Object.fromEntries(Object.entries(models).map(([model, amount]) => [model, round(amount)])),
  }
}

/**
 * Project the billing state into the value the Web UI reads.
 *
 * Money is computed against BOTH published rate cards. DeepSeek bills an
 * account in exactly one of them, and the account — not this plugin — decides
 * which: the surface takes the side the account's own balance is denominated
 * in. Nothing here guesses, and no figure is ever a converted one.
 *
 * `counterfactual` is what the same tokens would have cost billed entirely at
 * one tariff — the honest way to show what the time-of-use switchover, or a
 * cold cache, is worth on this session's actual traffic.
 * @param {object} state - the folded billing state.
 * @param {string} [preferred] - configured currency, or `auto` to let the surface decide.
 * @returns {object} the wire value for the `costMeter` projection key.
 */
export function view(state, preferred = 'auto') {
  const models = new Map()
  const totals = { miss: 0, hit: 0, out: 0 }
  let requests = 0
  let unpricedRequests = 0

  for (const [key, tokens] of Object.entries(state.bills)) {
    if (tokens.requests === 0 && tokens.miss === 0 && tokens.hit === 0 && tokens.out === 0) continue
    const model = key.slice(key.indexOf('\u0000') + 1)
    const priced = isPriced(model)
    const held = models.get(model) ?? { model, priced, miss: 0, hit: 0, out: 0, requests: 0 }
    models.set(model, {
      ...held,
      miss: held.miss + tokens.miss,
      hit: held.hit + tokens.hit,
      out: held.out + tokens.out,
      requests: held.requests + tokens.requests,
    })
    totals.miss += tokens.miss
    totals.hit += tokens.hit
    totals.out += tokens.out
    requests += tokens.requests
    if (!priced) unpricedRequests += tokens.requests
  }

  // Web search stays out of `cost`: that is an estimate from reported tokens,
  // and these are ceilings — adding one to the other would make the total
  // neither. Both periods are priced; `waivedUpTo` is what the free
  // searches would have cost at the per-request rate.
  const search = state.search ?? emptySearch()
  const ceiling = (count, currency) => round((count * REQUEST_RATES.search[currency]) / REQUEST_RATE_UNIT)

  return {
    preferred,
    requests,
    tokens: totals,
    money: Object.fromEntries(CURRENCIES.map(currency => [currency, {
      ...priceIn(state.bills, currency),
      search: { upTo: ceiling(search.billed.upTo, currency), waivedUpTo: ceiling(search.free.upTo, currency) },
    }])),
    search: {
      requests: search.free.requests + search.billed.requests,
      upTo: search.free.upTo + search.billed.upTo,
      billedRequests: search.billed.requests,
      billedUpTo: search.billed.upTo,
    },
    models: [...models.values()]
      .sort((left, right) =>
        (right.miss + right.hit + right.out) - (left.miss + left.hit + left.out)
        || left.model.localeCompare(right.model)),
    unpricedRequests,
    ...state.firstAt === null ? {} : { firstAt: state.firstAt },
    ...state.lastAt === null ? {} : { lastAt: state.lastAt },
  }
}

/** Money carries eight decimals: a single cheap request is worth ~1e-6 and must not round to nothing. */
const round = amount => Math.round(amount * 1e8) / 1e8

/**
 * Structural check on the fold state, standing in for the Zod schema the
 * registry's `stateSchema` names. Unlike {@link schema} this one IS input
 * parsing: from `@deepseek-ai/dsh-session-projection` 0.1.1-rc.1 the registry
 * restores a checkpoint by feeding the persisted row through it, so a row
 * written by an older or corrupted build must be rejected rather than folded
 * onto. Shape only — the numbers are the fold's business.
 */
export const stateSchema = {
  /**
   * Validate one persisted fold state.
   * @param {unknown} value - the checkpointed state.
   * @returns {object} the same value when it holds.
   */
  parse(value) {
    const fail = (reason) => { throw new Error(`dsh-meter: malformed costMeter state (${reason})`) }
    const count = (amount, field) => {
      if (!Number.isInteger(amount) || amount < 0) fail(`${field} is not a count`)
    }
    const stamp = (time, field) => {
      if (time !== null && (typeof time !== 'number' || !Number.isFinite(time))) fail(`${field} is not a timestamp or null`)
    }
    const object = (held, field) => {
      if (typeof held !== 'object' || held === null || Array.isArray(held)) fail(`${field} is not an object`)
      return held
    }

    object(value, 'state')
    for (const [key, bucket] of Object.entries(object(value.bills, 'bills'))) {
      object(bucket, `bills[${key}]`)
      for (const field of ['miss', 'hit', 'out', 'requests']) count(bucket[field], `bills[${key}].${field}`)
    }
    if (value.last !== null) {
      const last = object(value.last, 'last')
      if (typeof last.key !== 'string') fail('last.key is not a string')
      object(last.sample, 'last.sample')
      for (const field of ['miss', 'hit', 'out']) count(last.sample[field], `last.sample.${field}`)
    }
    if (value.step !== null) {
      const step = object(value.step, 'step')
      stamp(step.time, 'step.time')
    }
    if (value.route !== null) object(value.route, 'route')
    stamp(value.firstAt, 'firstAt')
    stamp(value.lastAt, 'lastAt')
    // Absent on a state folded before searches were counted. `stateVersion`
    // refolds those, and the fold reads a missing ledger as empty either way.
    if (value.search !== undefined) {
      object(value.search, 'search')
      for (const period of ['free', 'billed']) {
        object(value.search[period], `search.${period}`)
        for (const field of ['requests', 'upTo']) count(value.search[period][field], `search.${period}.${field}`)
      }
    }
    return value
  },
}

/**
 * Structural check on the projection value, standing in for the Zod schema the
 * registry's typed contract names — the value is produced by {@link view} in
 * this same module, so this is a tripwire against a fold bug, not input parsing.
 */
export const schema = {
  /**
   * Validate one projection value.
   * @param {unknown} value - the `view` output.
   * @returns {object} the same value when it holds.
   */
  parse(value) {
    const fail = (reason) => { throw new Error(`dsh-meter: malformed costMeter projection (${reason})`) }
    if (typeof value !== 'object' || value === null) fail('not an object')
    const money = (amount, field) => {
      if (typeof amount !== 'number' || !Number.isFinite(amount) || amount < 0) fail(`${field} is not a non-negative number`)
    }
    if (!Array.isArray(value.models)) fail('models is not an array')
    if (!Number.isInteger(value.requests) || value.requests < 0) fail('requests is not a count')
    for (const field of ['requests', 'upTo', 'billedRequests', 'billedUpTo']) {
      if (!Number.isInteger(value.search?.[field]) || value.search[field] < 0) fail(`search.${field} is not a count`)
    }
    for (const currency of CURRENCIES) {
      const priced = value.money?.[currency]
      if (priced === undefined) fail(`money.${currency} is absent`)
      money(priced.cost, `money.${currency}.cost`)
      money(priced.search?.upTo, `money.${currency}.search.upTo`)
      money(priced.search?.waivedUpTo, `money.${currency}.search.waivedUpTo`)
      for (const key of ['miss', 'hit', 'out']) money(priced.byBucket?.[key], `money.${currency}.byBucket.${key}`)
      for (const key of ['flat', 'offpeak', 'peak']) money(priced.byTariff?.[key], `money.${currency}.byTariff.${key}`)
      for (const key of ['flat', 'offpeak', 'peak', 'noCache']) {
        money(priced.counterfactual?.[key], `money.${currency}.counterfactual.${key}`)
      }
      for (const entry of value.models) {
        if (entry.priced) money(priced.modelCost?.[entry.model], `money.${currency}.modelCost[${entry.model}]`)
      }
    }
    return value
  },
}

/* ------------------------------------------------------------------ *
 * Display helpers — shared so the dock line, the card, and any future
 * surface round money the same way.
 * ------------------------------------------------------------------ */

/**
 * A published rate at the precision DeepSeek publishes it, no padding:
 * `¥0.05`, `¥1.5`, `$0.0028`, `¥27`.
 *
 * Deliberately not {@link formatMoney}. That one pads a computed cost to a
 * fixed width so a column of session totals lines up and a sub-cent figure
 * survives. A rate card is a quotation, not a total: padding `¥1.5` to `¥1.50`
 * next to `¥0.0500` invents precision the vendor never published and makes one
 * column carry two decimal conventions.
 * @param {number} amount - the listed rate per 1M tokens.
 * @param {string} currency - `usd` or `cny`.
 * @returns {string} display string with its symbol.
 */
export function formatRate(amount, currency) {
  return `${CURRENCY_SYMBOL[currency] ?? ''}${String(amount)}`
}

/**
 * Money at a fixed useful precision: four decimals under a unit (a whole
 * session is often worth less than one cent), two above it, none above 1000.
 * @param {number} amount - cost in currency units.
 * @param {string} currency - `usd` or `cny`.
 * @returns {string} display string with its symbol.
 */
export function formatMoney(amount, currency) {
  const symbol = CURRENCY_SYMBOL[currency] ?? ''
  const magnitude = Math.abs(amount)
  if (magnitude >= 1000) return `${symbol}${Math.round(amount)}`
  if (magnitude >= 1) return `${symbol}${amount.toFixed(2)}`
  if (magnitude === 0) return `${symbol}0`
  if (magnitude < 0.0001) return `<${symbol}0.0001`
  return `${symbol}${amount.toFixed(4)}`
}

/**
 * Compact token count, matching the harness stats line: 517 / 12.2K / 1.2M.
 * @param {number} count - token count.
 * @returns {string} display string.
 */
export function formatTokens(count) {
  const scaled = value => (value >= 100 ? String(Math.round(value)) : String(Math.round(value * 10) / 10))
  if (count < 1000) return String(Math.round(count))
  if (count < 1_000_000) return `${scaled(count / 1000)}K`
  return `${scaled(count / 1_000_000)}M`
}

/**
 * Coarse countdown for the tariff clock: 45s, 12m, 3h20m, 2d.
 * @param {number} ms - milliseconds remaining.
 * @returns {string} display string.
 */
export function formatCountdown(ms) {
  const seconds = Math.max(0, Math.round(ms / 1000))
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes}m`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return hours < 10 && minutes % 60 !== 0 ? `${hours}h${minutes % 60}m` : `${hours}h`
  return `${Math.floor(hours / 24)}d`
}
