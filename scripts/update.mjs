// Reads the NOL ticket lists and writes site/events.json for the calendar.
// Runs daily in GitHub Actions (see .github/workflows/update.yml).
//
// One pass with NOL World's filter (globalType=EN) gives the products sold on
// NOL World with their NOL World names; one pass without it gives every NOL
// product. Korean names, venues and presale schedules come from each product's
// Korean NOL page and are cached in data/names-ko.json, so each day only new
// products, products with a ticket open coming up, and entries older than 7
// days are read again.
//
// If any list fails, the script exits with an error before writing anything, so
// the site keeps the previous day's data.
import fs from "node:fs"

const API = "https://world.nol.com/api/ent-channel-out/v1/goods/list"
const PRODUCT_PAGE = "https://nol.yanolja.com/ticket/products/"
const PAGE_SIZE = 100 // the endpoint rejects anything above 100
const GENRES = ["CONCERT", "MUSICAL", "SPORTS", "EXHIBIT"]
const SCOPES = {
  world: { globalType: "EN", languageType: "EN" },
  all: { languageType: "KO" },
}
const OUT = "site/events.json"
const NAMES = "data/names-ko.json"
const NAME_TTL = 7 * 24 * 60 * 60 * 1000 // re-check a cached Korean name after 7 days
const UA = "Mozilla/5.0 (compatible; nol-ticket-calendar/1.0)"
// Product pages are read the same way they were verified (an ordinary browser request)
const PAGE_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36"

// Concert sub-genres -> calendar chip. Anything else is "c" (콘서트).
const CONCERT_SUB = { "03017": "i", "03024": "f", "03006": "m", "03025": "m" }
const SHOW_SUB = /토크|개그|마술|디너쇼|talk|comedy|magic|dinner/i
const DATE = /^\d{4}-\d{2}-\d{2}$/

async function fetchPage(scope, genre, page) {
  const url = new URL(API)
  url.search = new URLSearchParams({
    ...SCOPES[scope],
    includeNonPartnerGoods: "true",
    goodsStatus: "Y,D",
    genreType: genre,
    page: String(page),
    size: String(PAGE_SIZE),
  }).toString()
  let lastError
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetch(url, {
        headers: {
          accept: "application/json",
          "accept-language": "en-US,en;q=0.9",
          referer: `https://world.nol.com/en/ticket/genre/${genre}/products`,
          "user-agent": UA,
        },
        signal: AbortSignal.timeout(15_000),
      })
      if (!res.ok) throw new Error(`${scope} ${genre} page ${page}: HTTP ${res.status}`)
      const data = (await res.json())?.data
      if (!data || !Array.isArray(data.content)) throw new Error(`${scope} ${genre} page ${page}: unexpected response shape`)
      return data
    } catch (err) {
      lastError = err
      await new Promise((r) => setTimeout(r, 2000 * (attempt + 1)))
    }
  }
  throw lastError
}

async function fetchGenre(scope, genre) {
  const items = []
  let total = 0
  for (let page = 0; page < 20; page++) {
    const data = await fetchPage(scope, genre, page)
    total = data.totalElements
    items.push(...data.content)
    if (data.content.length < PAGE_SIZE || page >= data.totalPages - 1) break
  }
  // A partial list would silently drop shows, so treat it as a failed run.
  if (items.length < total) throw new Error(`${scope} ${genre}: got ${items.length} of ${total} products`)
  return items
}

// ---------- Korean NOL product page ----------

// The page embeds its data as escaped JSON; undo one level of escaping
const unesc = (t) => t.replace(/\\\\/g, "\u0000").replace(/\\"/g, '"').replace(/\u0000/g, "\\")

// Raw JSON text of the value after "key": (balanced for arrays/objects)
function rawValue(t, key) {
  const k = t.indexOf(`"${key}":`)
  if (k === -1) return null
  let i = k + key.length + 3
  while (t[i] === " ") i++
  const open = t[i]
  if (open === "[" || open === "{") {
    const close = open === "[" ? "]" : "}"
    let depth = 0, inStr = false
    for (let j = i; j < t.length && j < i + 50000; j++) {
      const c = t[j]
      if (inStr) { if (c === "\\") j++; else if (c === '"') inStr = false; continue }
      if (c === '"') inStr = true
      else if (c === open) depth++
      else if (c === close && --depth === 0) return t.slice(i, j + 1)
    }
    return null
  }
  if (open === '"') {
    let j = i + 1
    while (j < t.length && t[j] !== '"') j += t[j] === "\\" ? 2 : 1
    return t.slice(i, j + 1)
  }
  return t.slice(i, i + 30).split(/[,}\]]/)[0]
}
function value(t, key) {
  const raw = rawValue(t, key)
  if (raw == null) return null
  try { return JSON.parse(raw) } catch { return null }
}
const minute = (s) => (typeof s === "string" && /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}/.test(s) ? s.replace("T", " ").slice(0, 16) : null)

// JSON object starting at t[s] (balanced, string-aware), or null
function objectAt(t, s) {
  let depth = 0, inStr = false
  for (let j = s; j < t.length && j < s + 200000; j++) {
    const c = t[j]
    if (inStr) { if (c === "\\") j++; else if (c === '"') inStr = false; continue }
    if (c === '"') inStr = true
    else if (c === "{") depth++
    else if (c === "}" && --depth === 0) return { end: j + 1, text: t.slice(s, j + 1) }
  }
  return null
}

// Fields of the objects on the page whose goodsCode is this product. Pages also
// list related products (other matches, other dates), so the first "goodsName"
// on a page is not always this product's.
function productFields(t, code) {
  const merged = {}
  const needle = `"goodsCode":"${code}"`
  let k = t.indexOf(needle), seen = 0
  while (k !== -1 && seen < 20) {
    seen++
    // innermost object around this occurrence that parses and has the same goodsCode
    let s = k, tries = 0
    while ((s = t.lastIndexOf("{", s - 1)) !== -1 && tries++ < 40 && k - s < 60000) {
      const o = objectAt(t, s)
      if (!o || o.end <= k) continue
      let obj
      try { obj = JSON.parse(o.text) } catch { continue }
      if (obj && obj.goodsCode === code) {
        for (const [key, v] of Object.entries(obj)) if (merged[key] === undefined && v !== null && v !== "") merged[key] = v
        break
      }
    }
    k = t.indexOf(needle, k + needle.length)
  }
  return merged
}

// Presale rounds: [{ label, start, end|null }] from this product's own fields
function salesOf(f) {
  const sales = []
  const presales = f.presales ?? f.preSales
  // Name shown on the NOL page; "선예매" alone says nothing, so it is skipped
  const specific = (x) => { const v = String(x ?? "").trim(); return v && v !== "선예매" ? v : "" }
  const shown = specific(f.ticketOtherOpenName)
  if (Array.isArray(presales)) {
    for (const p of presales) {
      // concerts: bookingOpenTime/bookingEndTime, sports: minBookingOpenTime/maxBookingEndTime
      const start = minute(p?.bookingOpenTime ?? p?.minBookingOpenTime)
      if (!start) continue
      // button name -> name shown on the page (when there is one presale round) -> internal kind name
      const label = specific(p.buttonName) || (presales.length === 1 && shown) || String(p.preBookingKindName ?? "").trim() || "선예매"
      const kind = String(p.preBookingKindName ?? "").trim()
      // kind (NOL's internal category) is kept only when it differs from the shown name, for checking
      sales.push({ label, start, end: minute(p.bookingEndTime ?? p.maxBookingEndTime), ...(kind && kind !== label ? { kind } : {}) })
    }
  }
  // Some products only announce the presale start (ticket open type 3 = other open)
  if (!sales.length && Number(f.ticketOpenType) === 3) {
    const start = minute(f.ticketOpenDate)
    const label = String(f.ticketOtherOpenName ?? "").trim() || "선예매"
    if (start) sales.push({ label, start, end: null })
  }
  const seen = new Set()
  return sales
    .filter((x) => { const k = x.label + x.start; if (seen.has(k)) return false; seen.add(k); return true })
    .sort((a, b) => a.start.localeCompare(b.start))
}

// First value of `key` anywhere inside an object (a few levels deep)
function findKey(obj, key, depth = 0) {
  if (!obj || typeof obj !== "object" || depth > 4) return undefined
  if (obj[key] !== undefined && obj[key] !== null && obj[key] !== "") return obj[key]
  for (const v of Object.values(obj)) {
    const r = findKey(v, key, depth + 1)
    if (r !== undefined) return r
  }
  return undefined
}

// Show time text as written on NOL, tidied for display: HTML tags and entities removed,
// booking/cancel/sales-period notes dropped. Idempotent, so cached text is re-tidied.
const TIME_SKIP = /^(예매\s*가능\s*(시간|일시)?|취소\s*(마감|가능)|매수\s*제한|판매\s*기간|유효\s*기간|공연\s*장소|장소|상품명|러닝\s*타임)\s*[:：)]?/
function tidyTime(s) {
  let t = String(s ?? "")
  if (/^\$[0-9a-z]+$/i.test(t.trim())) return "" // an unresolved page reference, not text
  t = t.replace(/<\s*(br|\/?div|\/?p|\/?li)\b[^>]*>?/gi, "\n").replace(/<\/?[a-zA-Z][^>]*>?/g, " ")
  t = t.replace(/&nbsp;/g, " ").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/&(bull|middot);/g, "·").replace(/&darr;/g, "↓").replace(/&amp;/g, "&").replace(/&[a-z]+;/g, " ")
  const seen = new Set()
  return t
    .split(/\r?\n| \/ /)
    .map((x) => x.replace(/^[\s\-•·*※ㅇ○▶►]+/, "").replace(/^(공연|관람|경기|운영)\s*(시간|일시)?\s*[:：)]\s*/, "").replace(/\s+/g, " ").trim())
    .filter((x) => x && !TIME_SKIP.test(x) && !/자세히\s*보기/.test(x) && !/^<[^>]*$/.test(x) && x.length > 1 && !seen.has(x) && seen.add(x))
    .join(" / ")
    .slice(0, 300)
}

// Shorter dates for display: "2026년 10월 30일(금) 7PM(KST)" -> "30일(금) 7PM".
// Products running longer than two weeks keep the month ("7월 1일(수) ~ 12월 31일(목)").
function shortenDates(text, keepMonth) {
  if (!text) return text
  const day = (mo, d) => (keepMonth ? `${+mo}월 ${+d}일` : `${+d}일`)
  let t = text.replace(/\s*\(KST\)/gi, "")
  // with year: 2026년 10월 30일 / 2026.10.31 / 2026-11-07 / 2026. 11. 7.
  t = t.replace(/20\d{2}\s*[년.\-/]\s*(\d{1,2})\s*[월.\-/]\s*(\d{1,2})\s*[일.]?/g, (m, mo, d) => day(mo, d))
  // without year: 10월 30일 / 07월 01일
  t = t.replace(/(?<![\d.])(\d{1,2})월\s*(\d{1,2})일/g, (m, mo, d) => day(mo, d))
  // 10/29(목) -> 29일(목), only when months are dropped
  if (!keepMonth) t = t.replace(/(?<![\d/])(\d{1,2})\/(\d{1,2})(?=\s*\()/g, (m, mo, d) => `${+d}일`)
  return t.replace(/일\s+\(/g, "일(").replace(/\s+/g, " ").trim()
}

// Returns { data } on success, or { status } (HTTP status, or 0 for a network error)
async function fetchProduct(code) {
  try {
    const res = await fetch(PRODUCT_PAGE + code, {
      headers: { "user-agent": PAGE_UA, "accept-language": "ko-KR,ko;q=0.9" },
      signal: AbortSignal.timeout(20_000),
    })
    if (!res.ok) return { status: res.status }
    const t = unesc(await res.text())
    const f = productFields(t, code)
    const name = f.goodsName
    if (typeof name !== "string" || !name.trim()) return { status: "no-data" }
    // Presale fields may sit in a separate object; fall back to the page-wide value
    // only when the page's first product is this one
    if (f.presales === undefined && f.ticketOpenType === undefined && value(t, "goodsName") === name) {
      for (const key of ["presales", "ticketOpenType", "ticketOpenDate", "ticketOtherOpenName"]) {
        const v = value(t, key)
        if (v !== null && v !== "") f[key] = v
      }
    }
    const venue = f.placeName
    const ps = typeof f.playStartDate === "string" ? f.playStartDate.slice(0, 10) : ""
    // Show time: this product's own fields first; the page-wide value only when the
    // page's first product is this one (pages also list related products)
    let info = findKey(f, "playTimeInfo"), start = findKey(f, "playTime")
    if (info === undefined && start === undefined && value(t, "goodsName") === name) {
      info = value(t, "playTimeInfo") ?? undefined
    }
    const pt = typeof info === "string" && info.trim() ? tidyTime(info)
      : typeof start === "string" && /^\d{1,2}:\d{2}$/.test(start.trim()) ? start.trim() : ""
    const rt = Number(findKey(f, "runningTime")) || 0
    // Venue position, when the page carries one (field names vary, so look for the usual ones)
    const loc = {}
    for (const key of LOC_KEYS) {
      const v = findKey(f, key)
      if (v !== undefined && v !== null && v !== "" && typeof v !== "object") loc[key] = v
    }
    const g = posOf(loc)
    const data = { n: name.trim(), v: typeof venue === "string" ? venue.trim() : "", s: salesOf(f), ps, pt, rt, k: 7 }
    if (g) data.g = g
    return { data, locKeys: Object.keys(loc) }
  } catch {
    return { status: 0 }
  }
}

const LOC_KEYS = ["latitude", "longitude", "placeLatitude", "placeLongitude", "lat", "lng", "lon", "mapX", "mapY", "gpsX", "gpsY", "placeAddress", "address"]
const inKorea = (lat, lng) => lat > 32.8 && lat < 38.9 && lng > 124 && lng < 132
function posOf(loc) {
  const pairs = [["latitude", "longitude"], ["placeLatitude", "placeLongitude"], ["lat", "lng"], ["lat", "lon"], ["mapY", "mapX"], ["gpsY", "gpsX"]]
  for (const [a, b] of pairs) {
    const lat = Number(loc[a]), lng = Number(loc[b])
    if (inKorea(lat, lng)) return [Math.round(lat * 1e5) / 1e5, Math.round(lng * 1e5) / 1e5]
  }
  return null
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const MAX_READS = 800             // product pages per run; the rest continue the next day
const READ_BUDGET = 11 * 60e3     // stop reading pages after 11 minutes
const BLOCKED = new Set([403, 429, 503, 0])

// Reads product pages that are due, slowly, and updates the cache in place.
// Order: ticket open coming up (presales matter most) -> NOL World -> the rest.
const nowKst = () => new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 16).replace("T", " ")

// NOL removes a presale from the product page once it is over, so presale rounds
// that already started are kept from earlier reads even when the page no longer shows them.
function mergeSales(oldS, newS) {
  const out = Array.isArray(newS) ? [...newS] : []
  const now = nowKst()
  const has = (x) => out.some((y) => y.label === x.label && y.start === x.start)
  for (const x of Array.isArray(oldS) ? oldS : []) if (x && x.start && x.start <= now && !has(x)) out.push(x)
  return out.sort((a, b) => a.start.localeCompare(b.start))
}

async function updateProducts(goods, worldCodes, sportsCodes, cache) {
  const now = Date.now()
  const recent = new Date(now + 9 * 3600e3 - 2 * 864e5).toISOString().slice(0, 16).replace("T", " ") // KST, 2 days ago
  const byCode = new Map()
  for (const g of goods) if (g.goodsCode && !byCode.has(g.goodsCode)) byCode.set(g.goodsCode, g)
  const rank = (g) => {
    const c = cache[g.goodsCode]
    const opens = [g.bookingOpenTime ?? "", ...((c && c.s) || []).map((x) => x.start)]
    // (old-format entries are re-read too; see "due" below)
    if (opens.some((o) => o >= recent)) return 0
    return worldCodes.has(g.goodsCode) ? 1 : 2
  }
  const due = [...byCode.values()].filter((g) => {
    const c = cache[g.goodsCode]
    if (!c || Array.isArray(c) || !c.t || (c.k || 0) < 4) return true // k:4 = product-matched fields, page dates and show times
    if (sportsCodes.has(g.goodsCode) && c.k < 5) return true // k:5 = sports presale fields read
    if (c.s && c.s.length && c.k < 7) return true // k:7 = presale names as shown on NOL, with category
    if (now - c.t > NAME_TTL) return true
    return rank(g) === 0 && now - c.t > 12 * 3600e3 // open coming up: re-check every day
  }).sort((a, b) => rank(a) - rank(b) || ((cache[a.goodsCode]?.k || 0) >= 4 ? 1 : 0) - ((cache[b.goodsCode]?.k || 0) >= 4 ? 1 : 0))
    .map((g) => g.goodsCode)

  const stats = { due: due.length, read: 0, failed: 0, statuses: {}, stopped: null, locKeys: {} }
  const queue = due.slice(0, MAX_READS)
  let i = 0, blockedInRow = 0
  async function worker() {
    while (i < queue.length && !stats.stopped) {
      if (Date.now() - now > READ_BUDGET) { stats.stopped = "time"; break }
      const code = queue[i++]
      let r = await fetchProduct(code)
      if (r.status !== undefined && BLOCKED.has(r.status)) {
        await sleep(20_000) // back off once, then retry
        r = await fetchProduct(code)
      }
      if (r.data) {
        cache[code] = { ...r.data, s: mergeSales(cache[code]?.s, r.data.s), t: Date.now() }
        for (const k of r.locKeys || []) stats.locKeys[k] = (stats.locKeys[k] || 0) + 1
        stats.read++
        blockedInRow = 0
      } else {
        stats.failed++
        stats.statuses[r.status] = (stats.statuses[r.status] || 0) + 1
        if (BLOCKED.has(r.status) && ++blockedInRow >= 4) stats.stopped = "blocked"
      }
      await sleep(600)
    }
  }
  await Promise.all(Array.from({ length: 2 }, worker))
  if (!stats.stopped && due.length > queue.length) stats.stopped = "limit"
  return stats
}

// ---------- venue positions for the map ----------
// 1) the product page's own position, 2) a hand-checked list of frequent venues,
// 3) OpenStreetMap search (Nominatim, max 1 request a second; results are kept in events.json
//    as venueCache so each venue is searched once),
// 4) otherwise the centre of the venue's region, marked as approximate.
const KNOWN_VENUES = [
  [/KSPO\s*DOME|올림픽\s*체조\s*경기장/i, 37.5196, 127.1273],
  [/티켓링크\s*라이브\s*아레나|핸드볼\s*경기장|Handball/i, 37.5205, 127.1183],
  [/올림픽\s*홀|Olympic\s*Hall/i, 37.5163, 127.1296],
  [/우리금융\s*아트홀/i, 37.5188, 127.1262],
  [/올림픽공원\s*테니스장/i, 37.5216, 127.1158],
  [/고척\s*스카이\s*돔|Gocheok/i, 37.4982, 126.8671],
  [/잠실\s*실내\s*체육관|Jamsil\s*Indoor/i, 37.5167, 127.0757],
  [/잠실[^,]{0,10}주\s*경기장|Jamsil\s*(Olympic\s*)?(Main\s*)?Stadium/i, 37.5157, 127.0728],
  [/잠실[^,]{0,10}야구장|Jamsil\s*Baseball/i, 37.5122, 127.0719],
  [/잠실\s*학생\s*체육관/i, 37.5141, 127.0697],
  [/서울\s*월드컵\s*경기장|Seoul\s*World\s*Cup\s*Stadium/i, 37.5683, 126.8972],
  [/장충\s*체육관|Jangchung/i, 37.5583, 127.0070],
  [/블루\s*스퀘어|BLUE\s*SQUARE/i, 37.5408, 127.0029],
  [/샤롯데\s*씨어터|Charlotte\s*Theater/i, 37.5112, 127.1003],
  [/롯데\s*콘서트홀/i, 37.5131, 127.1025],
  [/롯데\s*뮤지엄|롯데월드타워/i, 37.5126, 127.1026],
  [/예술의\s*전당(?!.*(제천|청주|대전|광주|세종|의정부|안산|군포|이천))|Seoul\s*Arts\s*Center/i, 37.4786, 127.0118],
  [/세종\s*문화\s*회관|Sejong\s*Center/i, 37.5726, 126.9757],
  [/코엑스|COEX/i, 37.5118, 127.0592],
  [/LG\s*아트센터|LG\s*Arts\s*Center/i, 37.5669, 126.8296],
  [/충무\s*아트센터|Chungmu\s*Arts/i, 37.5655, 127.0154],
  [/국립\s*극장|National\s*Theater\s*of\s*Korea/i, 37.5528, 127.0013],
  [/국립\s*정동\s*극장/i, 37.5660, 126.9729],
  [/디큐브\s*링크\s*아트센터|D-?CUBE/i, 37.5084, 126.8893],
  [/인스파이어|INSPIRE|네이버\s*아레나|NAVER\s*ARENA/i, 37.4643, 126.3897],
  [/킨텍스|KINTEX/i, 37.6672, 126.7452],
  [/고양\s*종합\s*운동장|고양\s*스타디움/i, 37.6774, 126.7434],
  [/벡스코|BEXCO/i, 35.1690, 129.1361],
  [/소향\s*씨어터/i, 35.1696, 129.1306],
  [/드림\s*씨어터/i, 35.1460, 129.0670],
  [/엑스코|EXCO/i, 35.9070, 128.6131],
  [/대구\s*삼성\s*라이온즈\s*파크/i, 35.8411, 128.6817],
  [/수원\s*월드컵\s*경기장/i, 37.2865, 127.0369],
  [/수원\s*KT\s*위즈\s*파크/i, 37.2998, 127.0097],
  [/광주\s*기아\s*챔피언스\s*필드/i, 35.1683, 126.8890],
  [/국립\s*중앙\s*박물관/i, 37.5239, 126.9803],
  [/덕수궁/i, 37.5658, 126.9751],
  [/경복궁/i, 37.5796, 126.9770],
  [/창덕궁/i, 37.5794, 126.9910],
  [/창경궁/i, 37.5788, 126.9949],
  [/경희궁/i, 37.5712, 126.9686],
  [/동대문\s*디자인\s*플라자|DDP/i, 37.5665, 127.0092],
  [/더현대\s*서울/i, 37.5259, 126.9284],
  [/송도\s*컨벤시아/i, 37.3884, 126.6407],
]
// Region centres, used when a venue can't be placed (approximate)
const REGION_CENTRES = [
  [/seoul|서울/i, "서울", 37.5665, 126.9780], [/gyeonggi|경기/i, "경기", 37.2636, 127.0286], [/incheon|인천/i, "인천", 37.4563, 126.7052],
  [/busan|부산/i, "부산", 35.1796, 129.0756], [/daegu|대구/i, "대구", 35.8714, 128.6014], [/gwangju|광주/i, "광주", 35.1595, 126.8526],
  [/daejeon|대전/i, "대전", 36.3504, 127.3845], [/ulsan|울산/i, "울산", 35.5384, 129.3114], [/sejong|세종/i, "세종", 36.4800, 127.2890],
  [/gangwon|강원/i, "강원", 37.8813, 127.7298], [/충북|충청북|chungbuk/i, "충북", 36.6424, 127.4890], [/충남|충청남|chungnam/i, "충남", 36.8151, 127.1139],
  [/전북|전라북|jeonbuk/i, "전북", 35.8242, 127.1480], [/전남|전라남|jeonnam/i, "전남", 34.8118, 126.3922],
  [/경북|경상북|gyeongbuk/i, "경북", 36.5684, 128.7294], [/경남|경상남|gyeongnam/i, "경남", 35.2280, 128.6811], [/jeju|제주/i, "제주", 33.4996, 126.5312],
]
// City names in a venue name, for venues whose region is missing or too broad (approximate too)
const CITY_CENTRES = [
  // Seoul neighbourhoods often named in small venues
  ["대학로|명륜|혜화", 37.5822, 127.0018], ["홍대|합정|상수|서교", 37.5563, 126.9236], ["성수", 37.5445, 127.0560], ["한남", 37.5340, 127.0026],
  ["북촌|삼청|서촌|인사동", 37.5800, 126.9840], ["신사동|압구정|가로수길|청담", 37.5230, 127.0300], ["강남|역삼|선릉|삼성동", 37.5030, 127.0400],
  ["여의도", 37.5219, 126.9245], ["이태원|용산", 37.5345, 126.9940], ["명동|을지로|충무로", 37.5636, 126.9900], ["신촌|이대", 37.5598, 126.9425],
  ["수원", 37.2636, 127.0286], ["성남", 37.4200, 127.1265], ["고양|일산", 37.6584, 126.8320], ["용인", 37.2411, 127.1776], ["안양", 37.3943, 126.9568],
  ["부천", 37.5034, 126.7660], ["파주", 37.7600, 126.7800], ["광명", 37.4786, 126.8646], ["하남", 37.5393, 127.2149], ["이천", 37.2720, 127.4350],
  ["평택", 36.9921, 127.1129], ["안산", 37.3219, 126.8309], ["군포", 37.3616, 126.9352], ["의정부", 37.7381, 127.0338], ["화성|동탄", 37.1996, 126.8312],
  ["시흥", 37.3800, 126.8029], ["구리", 37.5943, 127.1296], ["포천", 37.8949, 127.2003], ["김포", 37.6153, 126.7156], ["남양주", 37.6360, 127.2165],
  ["강릉", 37.7519, 128.8761], ["원주", 37.3422, 127.9202], ["춘천", 37.8813, 127.7298], ["태백", 37.1641, 128.9856], ["인제", 38.0697, 128.1707],
  ["여수", 34.7604, 127.6622], ["순천", 34.9507, 127.4872], ["광양", 34.9407, 127.6959], ["목포", 34.8118, 126.3922], ["담양", 35.3211, 126.9882],
  ["영암", 34.8002, 126.6967], ["함평", 35.0659, 126.5165], ["청주", 36.6424, 127.4890], ["충주", 36.9910, 127.9259], ["제천", 37.1326, 128.1910],
  ["천안", 36.8151, 127.1139], ["아산|이순신", 36.7898, 127.0018], ["공주", 36.4465, 127.1190], ["부여", 36.2756, 126.9098], ["전주", 35.8242, 127.1480],
  ["익산", 35.9483, 126.9577], ["군산", 35.9676, 126.7366], ["포항", 36.0190, 129.3435], ["경주", 35.8562, 129.2247], ["안동", 36.5684, 128.7294],
  ["구미", 36.1195, 128.3446], ["창원", 35.2280, 128.6811], ["김해", 35.2285, 128.8894], ["진주", 35.1800, 128.1076], ["함양", 35.5205, 127.7251],
  ["대구", 35.8714, 128.6014], ["부산|해운대|광안", 35.1796, 129.0756], ["광주", 35.1595, 126.8526], ["대전", 36.3504, 127.3845], ["울산", 35.5384, 129.3114],
  ["인천|송도|부평", 37.4563, 126.7052], ["제주", 33.4996, 126.5312], ["세종", 36.4800, 127.2890],
].map(([re, lat, lng]) => [new RegExp(re), re.split("|")[0], lat, lng])
const regionCentre = (region) => REGION_CENTRES.find((r) => r[0].test(region || "")) || null
// Approximate spot: a city named in the venue name, else the region's centre
// the place word that comes first in the name wins ("대구미술관" is 대구, not 구미)
function citySpot(name) {
  let best = null, at = Infinity
  for (const c of CITY_CENTRES) {
    const m = (name || "").match(c[0])
    if (m && m.index < at) { best = c; at = m.index }
  }
  return best
}
const roughSpot = (name, region) => citySpot(name) || regionCentre(region)
// How far a search result may be from that spot: a Seoul neighbourhood 6 km, a city 25 km,
// a metropolitan city 45 km, a province 130 km. Road names like "대학로" exist in many cities.
const SEOUL_HOODS = /^(대학로|홍대|성수|한남|북촌|신사동|강남|여의도|이태원|명동|신촌)$/
const METROS = /^(서울|인천|부산|대구|광주|대전|울산|세종)$/
const PROVINCES = /^(경기|강원|충북|충남|전북|전남|경북|경남|제주)$/
function spotRadius(spot) {
  const n = spot[1]
  if (SEOUL_HOODS.test(n)) return 8
  if (METROS.test(n)) return 45
  if (PROVINCES.test(n)) return 130
  return 25
}
const nearSpot = (g, spot) => !spot || distKm(g[0], g[1], spot[2], spot[3]) <= spotRadius(spot)
const venueKeyOf = (e) => (e.venueKo || e.venue || "").replace(/\s+/g, "").toLowerCase()
const distKm = (a, b, c, d) => {
  const R = 6371, rad = Math.PI / 180, x = (d - b) * rad * Math.cos(((a + c) / 2) * rad), y = (c - a) * rad
  return Math.sqrt(x * x + y * y) * R
}
const GEO_UA = "nol-ticket-calendar/1.0 (+https://github.com/nolworld/nol-ticket-calendar)"
const MAX_GEO = 150                 // OpenStreetMap searches per run (about 3 minutes); the rest continue the next day
const GEO_RETRY = 30 * 864e5        // try a venue that wasn't found again after 30 days

function geoQueries(name) {
  const clean = name.replace(/\(.*?\)|（.*?）|\[.*?\]|［.*?］/g, " ").replace(/[＆&·,/]+/g, " ").replace(/\s+/g, " ").trim()
  const words = clean.split(" ")
  const qs = [clean]
  // drop a hall or room name at the end: "블루스퀘어 우리은행홀" -> "블루스퀘어"
  if (words.length > 1 && /(홀|관|극장|씨어터|시어터|스테이지|룸|마당|전시장|전시실|미술관|센터|당|하우스|아레나|스튜디오)$|^\d/.test(words[words.length - 1])) qs.push(words.slice(0, -1).join(" "))
  if (words.length > 2) qs.push(words.slice(0, 2).join(" "))
  // the first word alone when it is a place name on its own ("성남아트센터", "대학로")
  // (not a road name such as "대학로" or "테헤란로": those exist in many cities)
  if (words.length > 1 && /[\uAC00-\uD7A3]{3,}/.test(words[0]) && !/(로|길)$/.test(words[0])) qs.push(words[0])
  return [...new Set(qs)].filter((q) => q.length >= 2)
}
async function nominatim(q) {
  const url = "https://nominatim.openstreetmap.org/search?format=jsonv2&limit=1&countrycodes=kr&accept-language=ko&q=" + encodeURIComponent(q)
  const res = await fetch(url, { headers: { "user-agent": GEO_UA, referer: "https://nolworld.github.io/nol-ticket-calendar/" }, signal: AbortSignal.timeout(15_000) })
  if (!res.ok) throw new Error("HTTP " + res.status)
  const list = await res.json()
  return Array.isArray(list) && list[0] ? [Number(list[0].lat), Number(list[0].lon)] : null
}
// Fill e.geo = [lat, lng, how] for every event; how: p page, k known list, o OpenStreetMap, r region centre
async function placeVenues(events, names, venues) {
  const stats = { venues: 0, page: 0, known: 0, osm: 0, region: 0, none: 0, searched: 0, found: 0, errors: 0 }
  // which venues to look up, most-used upcoming ones first
  const todayKst = new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10)
  const use = new Map()
  for (const e of events) {
    const k = venueKeyOf(e)
    if (!k) continue
    const u = use.get(k) || { name: e.venueKo || e.venue, region: e.region, n: 0, page: null }
    u.n += e.end >= todayKst ? 10 : 1
    if (!u.region && e.region) u.region = e.region
    const g = names[e.id]?.g
    if (g && !u.page) u.page = g
    use.set(k, u)
  }
  const pending = []
  for (const [k, u] of use) {
    const v = venues[k]
    if (u.page) { venues[k] = { g: u.page, s: "p", t: Date.now() }; continue }
    const known = KNOWN_VENUES.find((r) => r[0].test(u.name))
    if (known) { venues[k] = { g: [known[1], known[2]], s: "k", t: Date.now() }; continue }
    if (v && v.s === "o" && v.g) {
      if (nearSpot(v.g, roughSpot(u.name, u.region))) continue
      stats.rejected = (stats.rejected || 0) + 1     // too far from where the name says it is: search again
      delete venues[k]
    }
    if (v && v.s === "x" && Date.now() - v.t < GEO_RETRY) continue
    pending.push([k, u])
  }
  pending.sort((a, b) => b[1].n - a[1].n)
  let blocked = false
  for (const [k, u] of pending) {
    if (blocked || stats.searched >= MAX_GEO) break
    const centre = roughSpot(u.name, u.region)
    let hit = null
    for (const q of geoQueries(u.name)) {
      stats.searched++
      try {
        const g = await nominatim(q)
        // keep only results near the venue's region (names repeat across cities)
        if (g && inKorea(g[0], g[1]) && nearSpot(g, centre)) { hit = g; break }
      } catch (err) {
        stats.errors++
        if (/HTTP (403|429)/.test(String(err))) blocked = true
      }
      await sleep(1100)
      if (blocked) break
    }
    if (blocked) break
    venues[k] = hit ? { g: [Math.round(hit[0] * 1e5) / 1e5, Math.round(hit[1] * 1e5) / 1e5], s: "o", q: u.name, t: Date.now() } : { s: "x", q: u.name, t: Date.now() }
    if (hit) stats.found++
  }
  for (const e of events) {
    const k = venueKeyOf(e), v = venues[k]
    if (v && v.g) { e.geo = [v.g[0], v.g[1], v.s]; stats[v.s === "p" ? "page" : v.s === "k" ? "known" : "osm"]++; continue }
    const c = roughSpot(e.venueKo || e.venue, e.region)
    if (c) { e.geo = [c[2], c[3], "r", c[1]]; stats.region++ } else { delete e.geo; stats.none++ }
  }
  stats.venues = use.size
  // drop venues no longer used for a year
  for (const k of Object.keys(venues)) if (!use.has(k) && Date.now() - (venues[k].t || 0) > 365 * 864e5) delete venues[k]
  return stats
}

const valid = (g) => !!g.goodsCode && !!g.goodsName && DATE.test(g.playStartDate) && DATE.test(g.playEndDate)

function chipOf(g, genre) {
  if (genre === "MUSICAL") return "mu"
  if (genre === "SPORTS") return "sp"
  if (genre === "EXHIBIT") return "ex"
  if (SHOW_SUB.test(g.subGenreName ?? "")) return "e"
  return CONCERT_SUB[g.subGenreCode ?? ""] ?? "c"
}

function openOf(g) {
  const ot = g.bookingOpenTime ?? ""
  return /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}/.test(ot) ? ot.slice(0, 16) : null
}

const HANGUL = /[\uAC00-\uD7A3]/

// Page data is used only when it belongs to this product: some series pages
// (e.g. league matches) carry another match's details, so a page whose show
// date differs from the list's is ignored.
function pageData(g, names) {
  const c = names[g.goodsCode]
  if (!c || Array.isArray(c) || (c.k || 0) < 4) return null
  if (c.ps && c.ps !== g.playStartDate) return null
  return c
}

function imageUrl(u) {
  const s = String(u ?? "").trim()
  return /^https?:\/\//.test(s) ? s.replace(/^http:/, "https:") : ""
}

// Region group: "cap" = 서울/수도권 (서울·경기·인천), "etc" = other regions, null = unknown
function areaOf(regionName) {
  const r = String(regionName ?? "").trim()
  if (!r) return null
  // NOL writes some regions in Korean ("경기") and some in English ("Seoul")
  return /서울|경기|인천|seoul|gyeonggi|incheon/i.test(r) ? "cap" : "etc"
}

function baseEvent(g, genre, names, onWorld) {
  const c = pageData(g, names)
  const listName = g.goodsName.trim()
  return {
    id: g.goodsCode,
    genre: chipOf(g, genre),
    start: g.playStartDate,
    end: g.playEndDate < g.playStartDate ? g.playStartDate : g.playEndDate,
    open: openOf(g),
    // NOL World products: the Korean list carries the NOL World name, so use the page's
    // Korean name. Domestic products: the list name is the Korean name already.
    nameKo: onWorld ? (c?.n || listName) : (HANGUL.test(listName) || !c?.n ? listName : c.n),
    venueKo: c?.v || (g.placeName ?? "").trim(),
    sales: c?.s?.length ? c.s : undefined,
    // Poster images on NOL's image server: a small one for list thumbnails, a larger fallback
    thumb: imageUrl(g.goodsSmallImageUrl) || undefined,
    poster: imageUrl(g.posterImageUrl) || imageUrl(g.goodsLargeImageUrl) || undefined,
    region: String(g.regionName ?? "").trim() || undefined,
    area: areaOf(g.regionName) || undefined,
    time: (c?.pt && shortenDates(tidyTime(c.pt), (Date.parse(g.playEndDate) - Date.parse(g.playStartDate)) / 864e5 > 14)) || undefined,
    runtime: c?.rt || undefined,
    krUrl: `https://nol.yanolja.com/ticket/products/${g.goodsCode}`,
    world: false,
    name: null,
    venue: null,
    url: null,
  }
}

// Earlier versions of site/events.json from the repository's commit history
// (public repository, read without a token). Newest snapshot wins for each product.
async function backfillFromHistory(repo, keep) {
  const headers = { "user-agent": UA, accept: "application/vnd.github+json" }
  const res = await fetch(`https://api.github.com/repos/${repo}/commits?path=site/events.json&per_page=100`, { headers, signal: AbortSignal.timeout(20_000) })
  if (!res.ok) throw new Error(`commit list: HTTP ${res.status}`)
  const commits = await res.json()
  const found = new Map()
  let ok = 0
  for (const c of commits) {
    try {
      const r = await fetch(`https://raw.githubusercontent.com/${repo}/${c.sha}/site/events.json`, { headers: { "user-agent": UA }, signal: AbortSignal.timeout(20_000) })
      if (!r.ok) continue
      const snap = await r.json()
      ok++
      for (const e of snap.events || []) if (!found.has(e.id) && keep(e)) found.set(e.id, e)
    } catch {}
    await new Promise((r) => setTimeout(r, 200))
  }
  console.log(`History backfill: ${ok}/${commits.length} snapshots read, ${found.size} ended shows recovered`)
  return { events: [...found.values()], complete: commits.length > 0 && ok === commits.length }
}

// One-time: presale rounds that disappeared from product pages before mergeSales
// existed are recovered from recent daily snapshots in the repository history.
async function restoreSalesFromHistory(repo, cache) {
  const headers = { "user-agent": UA, accept: "application/vnd.github+json" }
  const res = await fetch(`https://api.github.com/repos/${repo}/commits?path=site/events.json&per_page=30`, { headers, signal: AbortSignal.timeout(20_000) })
  if (!res.ok) throw new Error(`commit list: HTTP ${res.status}`)
  const commits = await res.json()
  let recovered = 0, read = 0
  for (const c of commits) {
    try {
      const r = await fetch(`https://raw.githubusercontent.com/${repo}/${c.sha}/site/events.json`, { headers: { "user-agent": UA }, signal: AbortSignal.timeout(20_000) })
      if (!r.ok) continue
      const snap = await r.json()
      read++
      for (const e of snap.events || []) {
        const entry = cache[e.id]
        if (!entry || Array.isArray(entry) || !Array.isArray(e.sales) || !e.sales.length) continue
        const before = (entry.s || []).length
        entry.s = mergeSales(entry.s, e.sales)
        recovered += entry.s.length - before
      }
    } catch {}
    await new Promise((r) => setTimeout(r, 200))
  }
  if (!read) throw new Error("no snapshots could be read")
  console.log(`Presale recovery: ${read}/${commits.length} snapshots read, ${recovered} presale rounds recovered`)
  return recovered
}

async function main() {
  const started = Date.now()
  const jobs = GENRES.flatMap((genre) => Object.keys(SCOPES).map((scope) => ({ genre, scope })))
  const results = await Promise.all(jobs.map((j) => fetchGenre(j.scope, j.genre)))

  let names = {}
  try { names = JSON.parse(fs.readFileSync(NAMES, "utf8")) } catch {}
  const all = results.flat()
  const codes = [...new Set(all.map((g) => g.goodsCode).filter(Boolean))]
  const worldCodes = new Set()
  jobs.forEach((job, i) => { if (job.scope === "world") for (const g of results[i]) worldCodes.add(g.goodsCode) })
  const sportsCodes = new Set()
  jobs.forEach((job, i) => { if (job.genre === "SPORTS") for (const g of results[i]) sportsCodes.add(g.goodsCode) })
  const lookup = await updateProducts(all, worldCodes, sportsCodes, names)
  let prevMeta = {}
  try { prevMeta = JSON.parse(fs.readFileSync(OUT, "utf8")) } catch {}
  let salesRestored = !!prevMeta.salesRestored, salesRecovered = 0
  if (!salesRestored && process.env.GITHUB_REPOSITORY) {
    try {
      salesRecovered = await restoreSalesFromHistory(process.env.GITHUB_REPOSITORY, names)
      salesRestored = true
    } catch (err) {
      console.error("Presale history recovery failed, will retry next run:", err)
    }
  }
  const live = new Set(codes)
  for (const code of Object.keys(names)) if (!live.has(code)) delete names[code]

  const byId = new Map()
  const counts = { world: {}, all: {} }
  for (const g of GENRES) { counts.world[g] = 0; counts.all[g] = 0 }

  // Korean NOL list first: every product
  jobs.forEach((job, i) => {
    if (job.scope !== "all") return
    for (const g of results[i]) {
      if (!valid(g) || byId.has(g.goodsCode)) continue
      byId.set(g.goodsCode, baseEvent(g, job.genre, names, worldCodes.has(g.goodsCode)))
      counts.all[job.genre]++
    }
  })
  // NOL World list: mark products sold there and attach their NOL World names
  jobs.forEach((job, i) => {
    if (job.scope !== "world") return
    for (const g of results[i]) {
      if (!valid(g)) continue
      let e = byId.get(g.goodsCode)
      if (e?.world) continue
      if (!e) { e = baseEvent(g, job.genre, names, true); byId.set(g.goodsCode, e); counts.all[job.genre]++ }
      e.world = true
      e.name = g.goodsName.trim()
      e.venue = (g.placeName ?? "").trim()
      e.url = `https://world.nol.com/en/ticket/products/${g.goodsCode}`
      counts.world[job.genre]++
    }
  })

  const events = [...byId.values()]
  if (!events.some((e) => e.world)) throw new Error("NOL World returned no products")

  // Past calendar: shows that ended and dropped off NOL's lists are kept from the
  // previous run's data (up to one year). Products that vanished before ending
  // (likely cancelled) are not kept.
  let archived = 0, backfilled = false, restored = 0
  const kst = (days) => new Date(Date.now() + 9 * 3600e3 - days * 864e5).toISOString().slice(0, 10)
  const today = kst(0), oldest = kst(365)
  const keep = (e) => e && e.id && !byId.has(e.id) && typeof e.end === "string" && e.end < today && e.end >= oldest
  let prevData = {}
  try { prevData = JSON.parse(fs.readFileSync(OUT, "utf8")) } catch {}
  for (const e of prevData.events || []) {
    if (keep(e)) { byId.set(e.id, e); events.push({ ...e, area: areaOf(e.region) || undefined, archived: true }); archived++ }
  }
  backfilled = !!prevData.backfilled
  // One-time: recover ended shows from earlier daily snapshots kept in the repository history
  if (!backfilled && process.env.GITHUB_REPOSITORY) {
    try {
      const r = await backfillFromHistory(process.env.GITHUB_REPOSITORY, keep)
      for (const e of r.events) { byId.set(e.id, e); events.push({ ...e, archived: true }); restored++ }
      archived += restored
      backfilled = r.complete
    } catch (err) {
      console.error("History backfill failed, will retry next run:", err)
    }
  }
  events.sort((a, b) => a.start.localeCompare(b.start) || a.id.localeCompare(b.id))

  // Map positions (never fails the run)
  let geo = null
  const venueCache = prevData.venueCache && typeof prevData.venueCache === "object" ? prevData.venueCache : {}
  try { geo = await placeVenues(events, names, venueCache) } catch (err) { console.error("Venue positions skipped:", err) }

  const cached = codes.filter((c) => names[c] && (names[c].k || 0) >= 4).length
  // Summary at the top of the data: every product with a presale and how it is labeled
  const presales = events.filter((e) => e.sales && !e.archived).map((e) =>
    `${e.id} ${e.start} ${e.nameKo.slice(0, 40)} | ` + e.sales.map((x) => x.label + (x.kind ? ` (분류: ${x.kind})` : "")).join(", "))
  const pages = { ...lookup, cached, total: codes.length, withPresale: presales.length, archived, presales }
  pages.restored = restored
  pages.salesRecovered = salesRecovered
  const regions = {}
  for (const e of events) if (!e.archived) { const k = `${e.region || "(없음)"}→${e.area || "?"}`; regions[k] = (regions[k] || 0) + 1 }
  pages.regions = regions
  pages.geo = geo
  const data = { updatedAt: new Date().toISOString(), pages, backfilled, salesRestored, source: "https://world.nol.com/en/ticket", counts, events, venueCache }
  fs.mkdirSync("site", { recursive: true })
  fs.mkdirSync("data", { recursive: true })
  fs.writeFileSync(OUT, JSON.stringify(data))
  fs.writeFileSync(NAMES, JSON.stringify(names, null, 0))
  console.log(
    `Updated ${events.length} NOL products (${events.filter((e) => e.world).length} on NOL World);`,
    `product pages read ${lookup.read}/${lookup.due} (failed ${lookup.failed} ${JSON.stringify(lookup.statuses)}${lookup.stopped ? ", stopped: " + lookup.stopped : ""}) in ${Math.round((Date.now() - started) / 1000)}s`,
    JSON.stringify(counts),
  )
}

main().catch((err) => {
  console.error("NOL refresh failed, keeping previous data:", err)
  process.exit(1)
})
