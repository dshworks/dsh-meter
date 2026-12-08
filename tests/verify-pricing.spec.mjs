import { afterEach, describe, expect, it, vi } from 'vitest'

import { REQUEST_RATES, SEARCH_FETCH_FROM, SEARCH_FREE_FROM } from '../lib/core.js'
import {
  fetchPage, hasPricingTable, holidayCalendarAlarm, requestRateDrift, scrape, scrapeHolidaysOffPeak,
  scrapeHolidaysOffPeakCn, scrapeRequestRates, scrapeSearchBillingFrom, scrapeSearchFreeFrom, scrapeWeekdayOnly,
  scrapeWeekdayOnlyCn, scrapeWindows, scrapeWindowsCn, searchFreeDrift,
} from '../scripts/verify-pricing.mjs'

/**
 * The drift alarm's parsing half, against synthetic pages.
 *
 * The alarm itself only ever runs against the live site, so its own bugs are
 * invisible in the happy case: a parser that quietly reads the wrong row still
 * exits 0. The timezone conversion is the sharpest edge — the Chinese page
 * states the schedule in Beijing time, and a converter that is silently wrong
 * would agree with the card forever while both drifted from the source.
 */

const table = (rows) => `<html><body><table>${rows.join('')}</table></body></html>`
const row = (...cells) => `<tr>${cells.map(cell => `<td>${cell}</td>`).join('')}</tr>`

/** The published table's shape: rowspan labels, a spec section above the prices, a count below. */
const EN_PAGE = table([
  row('MODEL', 'deepseek-v4-flash', 'deepseek-v4-flash-vision-exp', 'deepseek-v4-pro'),
  row('CONTEXT LENGTH', '1M'),
  row('MAX OUTPUT', 'MAXIMUM: 384K'),
  row('PRICING(1)', '1M INPUT TOKENS (CACHE HIT)', 'OFF-PEAK', '$0.007', '$0.007', '$0.022'),
  row('PEAK', '$0.014', '$0.014', '$0.044'),
  row('1M INPUT TOKENS (CACHE MISS)', 'OFF-PEAK', '$0.22', '$0.22', '$0.66'),
  row('PEAK', '$0.44', '$0.44', '$1.32'),
  row('1M OUTPUT TOKENS', 'OFF-PEAK', '$0.66', '$0.66', '$1.98'),
  row('PEAK', '$1.32', '$1.32', '$3.96'),
  row('Concurrency Limit(2)', '2500', '2500', '500'),
])

const CN_PAGE = table([
  row('模型', 'deepseek-v4-flash', 'deepseek-v4-flash-vision-exp', 'deepseek-v4-pro'),
  row('输出长度', '最大 384K'),
  row('价格(1)', '百万tokens输入（缓存命中）', '空闲时段', '0.05元', '0.05元', '0.15元'),
  row('高峰时段', '0.10元', '0.10元', '0.30元'),
  row('百万tokens输入（缓存未命中）', '空闲时段', '1.5元', '1.5元', '4.5元'),
  row('高峰时段', '3.0元', '3.0元', '9.0元'),
  row('百万tokens输出', '空闲时段', '4.5元', '4.5元', '13.5元'),
  row('高峰时段', '9.0元', '9.0元', '27.0元'),
  row('并发限制(2)', '2500', '2500', '500'),
])

describe('the table parser', () => {
  it('reads every model at both tariffs from the English table', () => {
    const { models, rates } = scrape(EN_PAGE)
    expect(models).toEqual(['deepseek-v4-flash', 'deepseek-v4-flash-vision-exp', 'deepseek-v4-pro'])
    // The vision variant is priced identically to flash on both pages. Reading
    // it from its own column rather than inheriting flash's is the point: the
    // day the vendor separates them, this parser must already be looking.
    expect(rates['deepseek-v4-flash-vision-exp'].peak).toEqual({ hit: 0.014, miss: 0.44, out: 1.32 })
    expect(rates['deepseek-v4-pro'].offpeak).toEqual({ hit: 0.022, miss: 0.66, out: 1.98 })
    expect(rates['deepseek-v4-flash'].peak).toEqual({ hit: 0.014, miss: 0.44, out: 1.32 })
  })

  it('reads the Chinese table, where prices carry a 元 suffix instead of a $ prefix', () => {
    const { rates } = scrape(CN_PAGE)
    expect(rates['deepseek-v4-flash-vision-exp'].offpeak).toEqual({ hit: 0.05, miss: 1.5, out: 4.5 })
    expect(rates['deepseek-v4-pro'].offpeak).toEqual({ hit: 0.15, miss: 4.5, out: 13.5 })
    expect(rates['deepseek-v4-flash'].peak).toEqual({ hit: 0.1, miss: 3, out: 9 })
  })

  it('takes nothing from the rows that are not prices', () => {
    // `MAX OUTPUT | MAXIMUM: 384K` sits above the price section and the
    // concurrency row sits below it with two bare numbers in model order —
    // the shape of a price row without being one.
    for (const page of [EN_PAGE, CN_PAGE]) {
      const { rates } = scrape(page)
      for (const model of Object.keys(rates)) {
        expect(Object.keys(rates[model]).sort()).toEqual(['offpeak', 'peak'])
        for (const tariff of ['offpeak', 'peak']) {
          expect(Object.keys(rates[model][tariff]).sort()).toEqual(['hit', 'miss', 'out'])
          expect(Object.values(rates[model][tariff])).not.toContain(2500)
        }
      }
    }
  })

  it('refuses a table of models that has no pricing section', () => {
    expect(() => scrape(table([row('MODEL', 'deepseek-v4-flash')]))).toThrow(/pricing section/)
  })

  /* The 2026-09-10 table, as served: V4.1 Flash took the name `deepseek-flash`,
   * every header carries a footnote marker, and not one model we priced the
   * day before is on it. The old parser found tables by "lists every model we
   * price", called this page a fallback shell, and the alarm reported "could
   * not read" for eight days while Flash's price had been cut. */
  const V41_PAGE = table([
    row('MODEL', 'deepseek-flash<sup>(1)</sup>', 'deepseek-v4-pro<sup>(2)</sup>'),
    row('MODEL VERSION', 'DeepSeek-V4.1-Flash', 'DeepSeek-V4-Pro-0813'),
    row('CONTEXT LENGTH', '1M'),
    row('PRICING<sup>(3)</sup>', '1M INPUT TOKENS (CACHE HIT)', 'OFF-PEAK', '$0.003', '$0.022'),
    row('PEAK', '$0.006', '$0.044'),
    row('1M INPUT TOKENS (CACHE MISS)', 'OFF-PEAK', '$0.15', '$0.66'),
    row('PEAK', '$0.3', '$1.32'),
    row('1M OUTPUT TOKENS', 'OFF-PEAK', '$0.6', '$1.98'),
    row('PEAK', '$1.2', '$3.96'),
    row('Concurrency Limit<sup>(4)</sup>', '2500', '500'),
  ])

  it('reads a renamed model and strips the footnote marker off its header', () => {
    const { models, rates } = scrape(V41_PAGE)
    expect(models).toEqual(['deepseek-flash', 'deepseek-v4-pro'])
    expect(rates['deepseek-flash'].offpeak).toEqual({ hit: 0.003, miss: 0.15, out: 0.6 })
    expect(rates['deepseek-flash'].peak).toEqual({ hit: 0.006, miss: 0.3, out: 1.2 })
    expect(rates['deepseek-v4-pro'].peak).toEqual({ hit: 0.044, miss: 1.32, out: 3.96 })
  })

  it('does not mistake a table of models it has never seen for a fallback shell', () => {
    const unknown = V41_PAGE.replaceAll('deepseek-flash', 'deepseek-v9-lightning').replaceAll('deepseek-v4-pro', 'deepseek-v9-pro')
    expect(hasPricingTable(unknown)).toBe(true)
    expect(scrape(unknown).models).toEqual(['deepseek-v9-lightning', 'deepseek-v9-pro'])
  })

  it('refuses a price row whose number count stops matching the model count', () => {
    const short = table([
      row('MODEL', 'deepseek-v4-flash', 'deepseek-v4-flash-vision-exp', 'deepseek-v4-pro'),
      row('PRICING(1)', '1M OUTPUT TOKENS', 'OFF-PEAK', '$0.66'),
    ])
    expect(() => scrape(short)).toThrow(/1 prices for 3 models/)
  })
})

describe('the peak-window footnotes', () => {
  it('reads the English footnote, which states UTC directly', () => {
    const page = '<p>(1) Off-peak rates are half of the peak rates. Peak hours are 01:00 - 04:00 and 06:00 - 10:00 UTC (all other hours are off-peak).</p>'
    expect(scrapeWindows(page)).toEqual([[1, 4], [6, 10]])
  })

  it('converts the Chinese footnote out of Beijing time', () => {
    const page = '<p>(1) 空闲时段价格为高峰时段价格的一半。高峰时段为北京时间 9:00 - 12:00、14:00 - 18:00（其余为空闲时段）。</p>'
    expect(scrapeWindowsCn(page)).toEqual([[1, 4], [6, 10]])
  })

  it('wraps a Beijing window that starts before 08:00 back into the previous UTC day', () => {
    // 02:00-06:00 Beijing is 18:00-22:00 UTC the day before. A converter that
    // subtracts without wrapping would produce negative hours and index the
    // schedule out of bounds.
    const page = '<p>高峰时段为北京时间 02:00 - 06:00（其余为空闲时段）。</p>'
    expect(scrapeWindowsCn(page)).toEqual([[18, 22]])
  })

  it('maps 08:00 Beijing to midnight UTC rather than to 24', () => {
    const page = '<p>高峰时段为北京时间 8:00 - 12:00（其余为空闲时段）。</p>'
    expect(scrapeWindowsCn(page)).toEqual([[0, 4]])
  })

  it('fails loudly when either footnote is gone, rather than reporting no windows', () => {
    expect(() => scrapeWindows('<p>nothing here</p>')).toThrow(/Peak hours are/)
    expect(() => scrapeWindowsCn('<p>nothing here</p>')).toThrow(/高峰时段/)
    expect(() => scrapeWindowsCn('<p>高峰时段为北京时间 9:00（其余为空闲时段）。</p>')).toThrow(/unpaired/)
  })
})

describe('the weekday clause', () => {
  /* Verbatim from the live pages on 2026-08-23. The clause sits immediately
   * after `UTC`, which is exactly where the previous `/Peak hours are ([^.]+)UTC/`
   * capture stopped — so these two strings are the regression. */
  const LIVE_EN = '<p>(1) Off-peak rates are half of the peak rates. Peak hours are 01:00 - 04:00 and 06:00 - 10:00 UTC, Monday through Friday (all other hours are off-peak).</p>'
  const LIVE_CN = '<p>(1) 空闲时段价格为高峰时段价格的一半。高峰时段为北京时间周一至周五 9:00 - 12:00、14:00 - 18:00（其余为空闲时段）。</p>'

  /* And verbatim from the page as it read until 2026-08-22 — the shape the
   * alarm must now call drift rather than pass. */
  const OLD_EN = '<p>(1) Off-peak rates are half of the peak rates. Peak hours are 01:00 - 04:00 and 06:00 - 10:00 UTC (all other hours are off-peak).</p>'
  const OLD_CN = '<p>(1) 空闲时段价格为高峰时段价格的一半。高峰时段为北京时间 9:00 - 12:00、14:00 - 18:00（其余为空闲时段）。</p>'

  it('reads the restriction off the live footnote, in both locales', () => {
    expect(scrapeWeekdayOnly(LIVE_EN)).toBe(true)
    expect(scrapeWeekdayOnlyCn(LIVE_CN)).toBe(true)
  })

  it('calls the pre-2026-08-22 footnote what it was: no restriction', () => {
    // The bug this whole check exists for. The old parser returned the same
    // [[1,4],[6,10]] for both of these and reported green either way.
    expect(scrapeWeekdayOnly(OLD_EN)).toBe(false)
    expect(scrapeWeekdayOnlyCn(OLD_CN)).toBe(false)
  })

  it('still reads the windows correctly out of the sentence that carries the clause', () => {
    // The clause must not break the number parse it sits next to.
    expect(scrapeWindows(LIVE_EN)).toEqual([[1, 4], [6, 10]])
    expect(scrapeWindowsCn(LIVE_CN)).toEqual([[1, 4], [6, 10]])
  })

  it('accepts the other ways a vendor might write it', () => {
    expect(scrapeWeekdayOnly('<p>Peak hours are 01:00 - 04:00 UTC on weekdays (all other hours are off-peak).</p>')).toBe(true)
    expect(scrapeWeekdayOnly('<p>Peak hours are 01:00 - 04:00 UTC, Mon-Fri (all other hours are off-peak).</p>')).toBe(true)
    expect(scrapeWeekdayOnlyCn('<p>高峰时段为北京时间工作日 9:00 - 12:00（其余为空闲时段）。</p>')).toBe(true)
  })

  it('refuses a page whose footnote it cannot find, rather than guessing', () => {
    expect(() => scrapeWeekdayOnly('<p>nothing here</p>')).toThrow(/Peak hours are/)
    expect(() => scrapeWeekdayOnlyCn('<p>nothing here</p>')).toThrow(/高峰时段/)
  })
})

describe('the holiday clause', () => {
  /* Verbatim from the live pages since 2026-09-19. The daily check failed on
   * these for ten days with "could not read the peak windows": the Chinese
   * sentence changed word order and the English one lost the parenthesis the
   * weekday parser was anchored on. Both parsers must read them. */
  const LIVE_EN = '<p>(2) Off-peak rates are half of the peak rates. Peak hours are 01:00 - 04:00 and 06:00 - 10:00 UTC, Monday through Friday, excluding Chinese public holidays. All other hours are off-peak, including weekends and Chinese public holidays in full.</p><p>(3) For more details on concurrency limits, see Rate Limit.</p>'
  const LIVE_CN = '<p>(2) 空闲时段价格为高峰时段价格的一半。北京时间周一至周五（不含中国法定节假日）9:00 - 12:00、14:00 - 18:00 为高峰时段；其余时段，包括周末及中国法定节假日全天均为空闲时段。</p><p>(3) 更多并发限制细节，请参考限速与隔离。</p>'
  /* The 2026-08-23 wording, which had no holiday clause. */
  const AUGUST_EN = '<p>(1) Off-peak rates are half of the peak rates. Peak hours are 01:00 - 04:00 and 06:00 - 10:00 UTC, Monday through Friday (all other hours are off-peak).</p>'
  const AUGUST_CN = '<p>(1) 空闲时段价格为高峰时段价格的一半。高峰时段为北京时间周一至周五 9:00 - 12:00、14:00 - 18:00（其余为空闲时段）。</p>'

  it('reads the windows and the weekdays out of the new wording, in both locales', () => {
    expect(scrapeWindows(LIVE_EN)).toEqual([[1, 4], [6, 10]])
    expect(scrapeWindowsCn(LIVE_CN)).toEqual([[1, 4], [6, 10]])
    expect(scrapeWeekdayOnly(LIVE_EN)).toBe(true)
    expect(scrapeWeekdayOnlyCn(LIVE_CN)).toBe(true)
  })

  it('sees the holiday clause, and does not invent one in the August wording', () => {
    expect(scrapeHolidaysOffPeak(LIVE_EN)).toBe(true)
    expect(scrapeHolidaysOffPeakCn(LIVE_CN)).toBe(true)
    expect(scrapeHolidaysOffPeak(AUGUST_EN)).toBe(false)
    expect(scrapeHolidaysOffPeakCn(AUGUST_CN)).toBe(false)
  })

  it('warns a month before the holiday calendar runs out, and not before', () => {
    // CN_HOLIDAYS_THROUGH is 2027-12-31 on the Beijing calendar.
    expect(holidayCalendarAlarm(Date.UTC(2026, 11, 7, 12, 0))).toBeNull()
    expect(holidayCalendarAlarm(Date.UTC(2027, 10, 30, 15, 59))).toBeNull()   // Beijing 11-30 23:59
    expect(holidayCalendarAlarm(Date.UTC(2027, 10, 30, 16, 0))).toMatch(/2027-12-31.*2028/)   // Beijing 12-01 00:00
  })
})

/**
 * The fallback shell.
 *
 * On 2026-09-05 the daily job started reporting "no header row names the
 * models" from GitHub's runners, four days running, while the same script read
 * the same URL cleanly from a developer machine twelve times out of twelve.
 * The bucket serving the docs (Tencent COS) answers HTTP 200 with the
 * quick-start index — a real page, no pricing table — and the parser called
 * that a shape change and paged a human. It is neither: it is a read we did
 * not get, and the answer is to ask again.
 */
describe('the fallback shell', () => {
  const SHELL = '<html><body><h1>Your First API Call</h1><table><tr><td>base_url</td></tr></table></body></html>'
  const REAL = '<html><body><table><tr><td>MODEL</td><td>deepseek-flash</td></tr><tr><td>PRICING</td><td>$0.15</td></tr></table></body></html>'

  const respond = (bodies) => {
    const queue = [...bodies]
    return async () => {
      const body = queue.shift()
      if (body instanceof Error) throw body
      return { ok: body !== undefined, status: body === undefined ? 503 : 200, text: async () => body ?? '' }
    }
  }

  afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers() })

  it('tells a shell apart from the page it is standing in for', () => {
    // The shell HAS a table — the base-url block at the top of the index. A
    // check for "any table at all" would wave it straight through.
    expect(hasPricingTable(SHELL)).toBe(false)
    expect(hasPricingTable(REAL)).toBe(true)
  })

  it('asks again when the first read is a shell, and returns the real page', async () => {
    vi.stubGlobal('fetch', respond([SHELL, REAL]))
    await expect(fetchPage('https://example.test/pricing/')).resolves.toBe(REAL)
  })

  it('retries past a transport error too', async () => {
    vi.stubGlobal('fetch', respond([new Error('ECONNRESET'), REAL]))
    await expect(fetchPage('https://example.test/pricing/')).resolves.toBe(REAL)
  })

  it('does not spend a retry on a page that arrived whole', async () => {
    const fetchMock = vi.fn(respond([REAL, SHELL]))
    vi.stubGlobal('fetch', fetchMock)
    await fetchPage('https://example.test/pricing/')
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('names the shell when every attempt is one, instead of blaming the parser', async () => {
    vi.stubGlobal('fetch', respond([SHELL, SHELL, SHELL, SHELL]))
    vi.useFakeTimers()
    // The old message was "no header row names the models", which reads as
    // "DeepSeek moved the table" and sends a human to the wrong place.
    // Assert before advancing the clock: attaching the handler afterwards
    // leaves the rejection unhandled and vitest reports an error beside a
    // green suite.
    const settled = expect(fetchPage('https://example.test/pricing/')).rejects.toThrow(/fallback shell/)
    await vi.advanceTimersByTimeAsync(60_000)
    await settled
  })
})

/**
 * The Search & Fetch table and its billing note, as both pages served them on
 * 2026-10-17 — copied from the live markup, not paraphrased, since the parser
 * finds the table by its unit column.
 */
const EN_REQUESTS = '<table><thead><tr><th>API</th><th>Unit</th><th>Price</th></tr></thead><tbody>'
  + '<tr><td>Search</td><td>Per 1,000 successful requests</td><td>$0.75</td></tr>'
  + '<tr><td>Fetch</td><td>Per 1,000 successful requests</td><td>$0.75</td></tr></tbody></table>'
  + '<p>Note: when you use the DeepSeek API through DeepSeek Harness, Claude Code, or Codex, server-side tool calls already hit the Search and Fetch APIs. These calls are currently free of charge; per-request billing starts at 00:00 Beijing time on November 1, 2026.</p>'
const CN_REQUESTS = '<table><thead><tr><th>API</th><th>计费单位</th><th>价格</th></tr></thead><tbody>'
  + '<tr><td>Search</td><td>每 1,000 次成功请求</td><td>5元</td></tr>'
  + '<tr><td>Fetch</td><td>每 1,000 次成功请求</td><td>5元</td></tr></tbody></table>'
  + '<p>请注意，当前用户在 DeepSeek Harness/Claude Code/Codex 中使用 DeepSeek API 时，已经会通过 Server 端工具调用访问到 Search/Fetch 接口，这部分 Search/Fetch 接口调用目前未计费，并将于北京时间 2026 年 11 月 1 日 00:00 起按次收取调用费用。</p>'

/**
 * The same tables as both pages served them on 2026-11-15, after the
 * 2026-11-13 release renamed the rows, dropped "successful" from the unit and
 * added per-page and speech tables beside them. Copied from the live markup.
 */
const EN_REQUESTS_1113 = '<table><thead><tr><th>Item</th><th>Unit</th><th>Price</th></tr></thead><tbody>'
  + '<tr><td>Search (text, image)</td><td>Per 1,000 searches</td><td>$0.75</td></tr>'
  + '<tr><td>Web fetch</td><td>Per 1,000 fetches</td><td>$0.75</td></tr></tbody></table>'
  + '<table><thead><tr><th>Item</th><th>Unit</th><th>Price</th></tr></thead><tbody><tr><td><a href="/guides/document_parsing">File parsing</a>, <a href="/guides/ocr">OCR API</a></td><td>Per 1,000 pages</td><td>$0.225</td></tr></tbody></table>'
  + '<table><thead><tr><th>API</th><th>Unit</th><th>List price</th><th>Limited-time price (50% off)</th></tr></thead><tbody><tr><td><a href="/guides/tts">Text to Speech (TTS)</a></td><td>Per 10,000 characters</td><td>$0.45</td><td>$0.225</td></tr><tr><td><a href="/guides/asr">Speech to Text (ASR)</a></td><td>Per hour of audio</td><td>$0.116</td><td>$0.058</td></tr></tbody></table>'
const CN_REQUESTS_1113 = '<table><thead><tr><th>项目</th><th>计费单位</th><th>价格</th></tr></thead><tbody>'
  + '<tr><td>搜索（文字、图片）</td><td>每 1,000 次</td><td>5元</td></tr>'
  + '<tr><td>网页抓取</td><td>每 1,000 次</td><td>5元</td></tr></tbody></table>'
  + '<table><thead><tr><th>项目</th><th>计费单位</th><th>价格</th></tr></thead><tbody><tr><td><a href="/zh-cn/guides/document_parsing">文件解析</a>、<a href="/zh-cn/guides/ocr">OCR API</a></td><td>每 1,000 页</td><td>1.5元</td></tr></tbody></table>'
  + '<table><thead><tr><th>API</th><th>计费单位</th><th>刊例价</th><th>限时折扣价（5 折）</th></tr></thead><tbody><tr><td><a href="/zh-cn/guides/tts">语音合成（TTS）</a></td><td>每 10,000 字符</td><td>3元</td><td>1.5元</td></tr><tr><td><a href="/zh-cn/guides/asr">语音识别（ASR）</a></td><td>每小时音频</td><td>0.78元</td><td>0.39元</td></tr></tbody></table>'

/**
 * Both pages as served on 2026-12-07, after the 2026-11-18 change: the table
 * covers the standalone APIs only, and a note says model-run searches no
 * longer bill per request. Copied from the live markup.
 */
const EN_REQUESTS_1118 = '<p>The <a href="/guides/search/">Search and Fetch APIs</a> are billed per use.</p>'
  + '<table><thead><tr><th>Item</th><th>Unit</th><th>Price</th></tr></thead><tbody><tr><td>Search API (text)</td><td>Per 1,000 successful requests</td><td>$0.75</td></tr><tr><td>Fetch API</td><td>Per 1,000 successful requests</td><td>$0.75</td></tr></tbody></table>'
  + '<p>For the billing rules, see <a href="/guides/search/">Search &amp; Fetch</a>.</p>'
  + '<p>Starting 12:00 on November 18, 2026 (Beijing Time, UTC+8), the server-side search and web fetch tool calls triggered when calling the model are no longer billed; the results they return are appended to the model context and billed as model token usage. Server-side search is triggered when you use the <a href="/guides/web_tools/">web tools</a>, the <a href="/guides/anthropic_api/#server-tool-usage"><code>web_search</code> tool in the Anthropic API</a> or the <a href="/guides/responses_api/#tools"><code>web_search</code> tool in the Responses API</a>.</p>'
const CN_REQUESTS_1118 = '<p><a href="/zh-cn/guides/search/">Search 与 Fetch API</a> 按次计费。</p>'
  + '<table><thead><tr><th>项目</th><th>计费单位</th><th>价格</th></tr></thead><tbody><tr><td>Search API（文字）</td><td>每 1,000 次成功请求</td><td>5元</td></tr><tr><td>Fetch API</td><td>每 1,000 次成功请求</td><td>5元</td></tr></tbody></table>'
  + '<p>计费规则见 <a href="/zh-cn/guides/search/">网页搜索与抓取</a>。</p>'
  + '<p>自北京时间 2026 年 11 月 18 日 12:00 起，调用模型时触发的服务端搜索、网页抓取，其工具调用本身不再计费；工具返回的结果会拼接到模型上下文中参与推理，按模型 Token 用量计费。使用以下接口时会触发服务端搜索：<a href="/zh-cn/guides/web_tools/">联网工具</a>、<a href="/zh-cn/guides/anthropic_api/#server-tool-usage">Anthropic API 的 <code>web_search</code> 工具</a>、<a href="/zh-cn/guides/responses_api/#tools">Responses API 的 <code>web_search</code> 工具</a>。</p>'

describe('model-run searches, free from 2026-11-18', () => {
  it('reads the 2026-11-18 tables and the free-from note in both locales, as 04:00 UTC', () => {
    expect(SEARCH_FREE_FROM).toBe(Date.UTC(2026, 10, 18, 4, 0, 0))
    expect(scrapeRequestRates(EN_REQUESTS_1118)).toEqual({ search: { per: 1000, price: 0.75 }, fetch: { per: 1000, price: 0.75 } })
    expect(scrapeRequestRates(CN_REQUESTS_1118)).toEqual({ search: { per: 1000, price: 5 }, fetch: { per: 1000, price: 5 } })
    expect(scrapeSearchFreeFrom(EN_REQUESTS_1118)).toBe(SEARCH_FREE_FROM)
    expect(scrapeSearchFreeFrom(CN_REQUESTS_1118)).toBe(SEARCH_FREE_FROM)
    expect(searchFreeDrift(scrapeSearchFreeFrom(EN_REQUESTS_1118), 'usd')).toEqual([])
    expect(searchFreeDrift(scrapeSearchFreeFrom(CN_REQUESTS_1118), 'cny')).toEqual([])
  })

  it('does not read the old free-until note as the free-from one', () => {
    expect(scrapeSearchFreeFrom(EN_REQUESTS)).toBeNull()
    expect(scrapeSearchFreeFrom(CN_REQUESTS)).toBeNull()
    expect(scrapeSearchFreeFrom(EN_REQUESTS_1113)).toBeNull()
  })

  it('names a note gone, since billing may be back, and a moved date', () => {
    expect(searchFreeDrift(null, 'usd').join('\n')).toMatch(/no longer billed per request is gone from the usd page/)
    expect(searchFreeDrift(SEARCH_FREE_FROM + 3_600_000, 'cny').join('\n')).toMatch(/card says \*\*2026-11-18T04:00:00\.000Z\*\*, DeepSeek says \*\*2026-11-18T05:00:00\.000Z\*\*/)
  })
})

describe('the per-request card', () => {
  const before = SEARCH_FETCH_FROM - 86_400_000
  const after = SEARCH_FETCH_FROM + 86_400_000

  it('reads both locales, past the token table on the same page', () => {
    expect(scrapeRequestRates(EN_PAGE + EN_REQUESTS)).toEqual({ search: { per: 1000, price: 0.75 }, fetch: { per: 1000, price: 0.75 } })
    expect(scrapeRequestRates(CN_PAGE + CN_REQUESTS)).toEqual({ search: { per: 1000, price: 5 }, fetch: { per: 1000, price: 5 } })
  })

  it('reads the 2026-11-13 tables: renamed rows, unit without "successful", and not the per-page or speech prices', () => {
    expect(scrapeRequestRates(EN_PAGE + EN_REQUESTS_1113)).toEqual({ search: { per: 1000, price: 0.75 }, fetch: { per: 1000, price: 0.75 } })
    expect(scrapeRequestRates(CN_PAGE + CN_REQUESTS_1113)).toEqual({ search: { per: 1000, price: 5 }, fetch: { per: 1000, price: 5 } })
    // The free-until note left both pages with the release; billing had already started.
    expect(scrapeSearchBillingFrom(EN_REQUESTS_1113)).toBeNull()
    const after = SEARCH_FETCH_FROM + 86_400_000
    expect(requestRateDrift(scrapeRequestRates(EN_REQUESTS_1113), null, 'usd', after)).toEqual([])
    expect(requestRateDrift(scrapeRequestRates(CN_REQUESTS_1113), null, 'cny', after)).toEqual([])
  })

  it('refuses two rows that read as one API instead of keeping the last', () => {
    const split = EN_REQUESTS_1113.replace('<td>Search (text, image)</td><td>Per 1,000 searches</td><td>$0.75</td></tr>',
      '<td>Search (text)</td><td>Per 1,000 searches</td><td>$0.75</td></tr><tr><td>Image search</td><td>Per 1,000 searches</td><td>$1.5</td></tr>')
    expect(() => scrapeRequestRates(split)).toThrow(/two rows read as `search`/)
  })

  it('reads the billing start out of either note as 16:00 UTC on Oct 31, not as midnight anywhere', () => {
    expect(scrapeSearchBillingFrom(EN_REQUESTS)).toBe(SEARCH_FETCH_FROM)
    expect(scrapeSearchBillingFrom(CN_REQUESTS)).toBe(SEARCH_FETCH_FROM)
    expect(scrapeSearchBillingFrom(EN_PAGE)).toBeNull()
  })

  it('agrees with the card as the pages stand', () => {
    expect(requestRateDrift(scrapeRequestRates(EN_REQUESTS), scrapeSearchBillingFrom(EN_REQUESTS), 'usd', before)).toEqual([])
    expect(requestRateDrift(scrapeRequestRates(CN_REQUESTS), scrapeSearchBillingFrom(CN_REQUESTS), 'cny', before)).toEqual([])
  })

  it('names a moved price, a new unit, and an API the card has never priced', () => {
    const moved = scrapeRequestRates(EN_REQUESTS.replace('$0.75</td></tr><tr><td>Fetch', '$1</td></tr><tr><td>Fetch')
      .replace('<td>Fetch</td><td>Per 1,000', '<td>Fetch</td><td>Per 100')
      + '<table><tr><td>Crawl</td><td>Per 1,000 successful requests</td><td>$2</td></tr></table>')
    const drift = requestRateDrift(moved, SEARCH_FETCH_FROM, 'usd', before).join('\n')
    expect(drift).toMatch(/`search` per 1000 requests \(usd\): card says \*\*0\.75\*\*, DeepSeek says \*\*1\*\*/)
    expect(drift).toMatch(/`fetch` \(usd\) is now quoted per \*\*100\*\* requests/)
    expect(drift).toMatch(/`crawl` is priced per request upstream but absent/)
  })

  it('names a dropped API rather than reading it as zero', () => {
    const { fetch: _gone, ...searchOnly } = scrapeRequestRates(EN_REQUESTS)
    expect(requestRateDrift(searchOnly, SEARCH_FETCH_FROM, 'usd', before)).toEqual([
      '`fetch` (usd) is on the per-request card but no longer in the published table',
    ])
  })

  it('names a moved billing date, and a note gone early, but not a note gone once billing has started', () => {
    const rates = scrapeRequestRates(EN_REQUESTS)
    expect(requestRateDrift(rates, SEARCH_FETCH_FROM + 86_400_000, 'usd', before).join('\n')).toMatch(/search billing starts/)
    expect(requestRateDrift(rates, null, 'usd', before).join('\n')).toMatch(/is gone from the usd page before the card's date/)
    expect(requestRateDrift(rates, null, 'usd', after)).toEqual([])
  })

  it('refuses a page with no per-request table, rather than reporting no rates', () => {
    expect(() => scrapeRequestRates(EN_PAGE)).toThrow(/prices an API per request/)
    expect(() => scrapeRequestRates(EN_REQUESTS.replace(/\$0\.75/g, 'TBD'))).toThrow(/no price/)
  })

  it('carries one price per API per currency, the same rule as the token card', () => {
    for (const byCurrency of Object.values(REQUEST_RATES)) expect(Object.keys(byCurrency).sort()).toEqual(['cny', 'usd'])
  })
})
