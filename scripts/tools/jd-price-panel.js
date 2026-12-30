/**
 * JD Price Pro v2.0 — 零慢慢买依赖 · 本地全栈交互式仪表盘与 JSON API
 *
 * 拦截路由：^https:\/\/item\.m\.jd\.com\/_jdprice\/
 * 升级亮点：
 * 1. 开箱零配置即享 180~365 天京东实付历史曲线 + 全网跨平台比价（京东 / 拼多多 / 天猫 / 抖音）
 * 2. 支持直接输入：京东链接 / 3.cn & u.jd.com 短链 / SKU / 或任意商品型号关键词直接查历史曲线！
 * 3. 手势交互式双轨 SVG 走势图（京东实付曲线 + 本机精准 SKU 点），点击任意历史点直达当日爆料领券攻略！
 * 4. 降价盯盘清单管理、一键现场巡检、通道自检与诊断日志。
 */

"use strict";

const VERSION = "2.1.0";
const PANEL_BASE = "https://item.m.jd.com/_jdprice";

const KEYS = {
  CFG: "jdpp:cfg",
  MMB_WEB: "jdpp:mmb_web",
  HIST_IDX: "jdpp:hist_idx",
  ITEM_PREFIX: "jdpp:item:",
  WATCH: "jdpp:watch",
  RECENT: "jdpp:recent",
  DIAG: "jdpp:diag",
  DEBOUNCE: "jdpp:debounce",
};

const DEFAULT_CFG = {
  notify: false,
  crossMall: true,
  useMmbWeb: false,
  inject: true,
  debounceSec: 0,
  cacheHours: 4,
  watchDropPct: 3,
  debug: false,
};

const MMB_WEB_SALT = "C5C3F201A8E8FC634D37A766A0299218";
const UA_IOS_SAFARI =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1";
const UA_SMZDM =
  "smzdm_android_V10.4.20 rv:860 (Pixel 7;Android13;zh)smzdmapp";

// ======================== 运行时适配器 ========================

function createRuntime() {
  const hasLoon = typeof $persistentStore !== "undefined" && typeof $httpClient !== "undefined";
  const hasQX = typeof $prefs !== "undefined" && typeof $task !== "undefined";

  function read(key) {
    try { return hasLoon ? $persistentStore.read(key) : hasQX ? $prefs.valueForKey(key) : null; } catch (_) { return null; }
  }
  function write(val, key) {
    try {
      const s = typeof val === "string" ? val : JSON.stringify(val);
      return hasLoon ? $persistentStore.write(s, key) : hasQX ? $prefs.setValueForKey(s, key) : false;
    } catch (_) { return false; }
  }
  function readJSON(key, fallback) {
    const raw = read(key);
    if (!raw) return fallback;
    try { return JSON.parse(raw); } catch (_) { return fallback; }
  }
  function httpFetch(options, timeoutMs) {
    const ms = Math.max(1000, Number(timeoutMs) || 4500);
    const method = String(options.method || "GET").toUpperCase();
    const req = { url: options.url, headers: options.headers || {} };
    if (options.body !== undefined && options.body !== null) req.body = options.body;

    const p = new Promise((resolve, reject) => {
      if (hasLoon) {
        const cb = (err, resp, body) => {
          if (err) return reject(new Error(typeof err === "string" ? err : String(err)));
          resolve({ status: (resp && (resp.status || resp.statusCode)) || 0, headers: (resp && resp.headers) || {}, body: body == null ? "" : String(body) });
        };
        if (method === "POST") $httpClient.post(req, cb);
        else $httpClient.get(req, cb);
        return;
      }
      if (hasQX) {
        req.method = method;
        $task.fetch(req).then(
          (resp) => resolve({ status: resp.statusCode || 0, headers: resp.headers || {}, body: String(resp.body || "") }),
          (reason) => reject(new Error((reason && reason.error) || String(reason)))
        );
        return;
      }
      reject(new Error("No HTTP client"));
    });

    let timer = null;
    const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("HTTP timeout " + ms + "ms")), ms); });
    return Promise.race([p, timeout]).finally(() => { if (timer) clearTimeout(timer); });
  }
  return { read, write, readJSON, httpFetch };
}

const $ = createRuntime();

// ======================== 基础工具与 MD5 ========================

function pad2(n) { return n < 10 ? "0" + n : String(n); }
function formatDate(ts) { const d = new Date(ts); return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`; }
function formatDateTime(ts) { const d = new Date(ts); return `${formatDate(ts)} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`; }
function todayStr() { return formatDate(Date.now()); }
function daysAgoStr(days) { return formatDate(Date.now() - days * 86400000); }

function toPrice(v) {
  if (v === null || v === undefined) return null;
  if (typeof v === "number") return isFinite(v) && v > 0 && v < 10000000 ? Math.round(v * 100) / 100 : null;
  const s = String(v).replace(/[¥￥,\s]/g, "");
  if (!/^\d+(?:\.\d{1,4})?$/.test(s)) return null;
  const n = parseFloat(s);
  return isFinite(n) && n > 0 && n < 10000000 ? Math.round(n * 100) / 100 : null;
}
function fmtYuan(n) { const p = toPrice(n); return p === null ? "-" : "¥" + (Number.isInteger(p) ? String(p) : p.toFixed(2).replace(/0$/, "")); }
function diffText(cur, ref) {
  const c = toPrice(cur), r = toPrice(ref);
  if (c === null || r === null) return "";
  const d = Math.round((c - r) * 100) / 100;
  if (Math.abs(d) < 0.01) return "持平";
  const pct = Math.round((Math.abs(d) / r) * 100);
  return d > 0 ? `高¥${d}(+${pct}%)` : `低¥${Math.abs(d)}(-${pct}%)`;
}
function safeDecode(s) { try { return decodeURIComponent(String(s).replace(/\+/g, " ")); } catch (_) { return String(s || ""); } }
function encodeRFC3986(str) { return encodeURIComponent(String(str)).replace(/[!'()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase()); }
function parseForm(raw) {
  const out = {};
  if (!raw || typeof raw !== "string") return out;
  raw.split("&").forEach((pair) => { const idx = pair.indexOf("="); if (idx > 0) out[safeDecode(pair.slice(0, idx))] = safeDecode(pair.slice(idx + 1)); });
  return out;
}
function parseQuery(url) {
  const qIdx = url.indexOf("?");
  if (qIdx < 0) return {};
  const end = url.indexOf("#", qIdx);
  return parseForm(end > 0 ? url.slice(qIdx + 1, end) : url.slice(qIdx + 1));
}
function normalizeJdImage(raw) {
  if (!raw || typeof raw !== "string") return "";
  let s = raw.trim();
  if (!s) return "";
  if (s.startsWith("//")) s = "https:" + s;
  if (s.startsWith("http://")) s = "https://" + s.slice(7);
  if (/^jfs\//i.test(s)) return "https://img14.360buyimg.com/n1/" + s;
  return /^https?:\/\//i.test(s) ? s : "";
}
function getCfg() {
  const saved = $.readJSON(KEYS.CFG, null);
  return Object.assign({}, DEFAULT_CFG, saved && typeof saved === "object" ? saved : {});
}
function logDiag(tag, msg, detail) {
  try {
    const list = $.readJSON(KEYS.DIAG, []);
    list.unshift({ at: Date.now(), t: formatDateTime(Date.now()), tag, msg: String(msg || "").slice(0, 140), detail: String(detail || "").slice(0, 180) });
    $.write(list.slice(0, 30), KEYS.DIAG);
  } catch (_) {}
}

function md5(str) {
  const enc = unescape(encodeURIComponent(String(str)));
  const bytes = new Array(enc.length);
  for (let i = 0; i < enc.length; i++) bytes[i] = enc.charCodeAt(i);
  const bitLen = bytes.length * 8;
  bytes.push(0x80);
  while (bytes.length % 64 !== 56) bytes.push(0);
  for (let i = 0; i < 4; i++) bytes.push((bitLen >>> (i * 8)) & 0xff);
  const hiLen = Math.floor(bitLen / 0x100000000);
  for (let i = 0; i < 4; i++) bytes.push((hiLen >>> (i * 8)) & 0xff);
  const add = (a, b) => (a + b) & 0xffffffff;
  const rotl = (x, c) => (x << c) | (x >>> (32 - c));
  const cmn = (q, a, b, x, s, t) => add(rotl(add(add(a, q), add(x, t)), s), b);
  const ff = (a, b, c, d, x, s, t) => cmn((b & c) | (~b & d), a, b, x, s, t);
  const gg = (a, b, c, d, x, s, t) => cmn((b & d) | (c & ~d), a, b, x, s, t);
  const hh = (a, b, c, d, x, s, t) => cmn(b ^ c ^ d, a, b, x, s, t);
  const ii = (a, b, c, d, x, s, t) => cmn(c ^ (b | ~d), a, b, x, s, t);
  let a = 0x67452301, b = 0xefcdab89, c = 0x98badcfe, d = 0x10325476;
  for (let i = 0; i < bytes.length; i += 64) {
    const x = new Array(16);
    for (let j = 0; j < 16; j++) x[j] = bytes[i + j * 4] | (bytes[i + j * 4 + 1] << 8) | (bytes[i + j * 4 + 2] << 16) | (bytes[i + j * 4 + 3] << 24);
    const oa = a, ob = b, oc = c, od = d;
    a = ff(a, b, c, d, x[0], 7, -680876936); d = ff(d, a, b, c, x[1], 12, -389564586); c = ff(c, d, a, b, x[2], 17, 606105819); b = ff(b, c, d, a, x[3], 22, -1044525330);
    a = ff(a, b, c, d, x[4], 7, -176418897); d = ff(d, a, b, c, x[5], 12, 1200080426); c = ff(c, d, a, b, x[6], 17, -1473231341); b = ff(b, c, d, a, x[7], 22, -45705983);
    a = ff(a, b, c, d, x[8], 7, 1770035416); d = ff(d, a, b, c, x[9], 12, -1958414417); c = ff(c, d, a, b, x[10], 17, -42063); b = ff(b, c, d, a, x[11], 22, -1990404162);
    a = ff(a, b, c, d, x[12], 7, 1804603682); d = ff(d, a, b, c, x[13], 12, -40341101); c = ff(c, d, a, b, x[14], 17, -1502002290); b = ff(b, c, d, a, x[15], 22, 1236535329);
    a = gg(a, b, c, d, x[1], 5, -165796510); d = gg(d, a, b, c, x[6], 9, -1069501632); c = gg(c, d, a, b, x[11], 14, 643717713); b = gg(b, c, d, a, x[0], 20, -373897302);
    a = gg(a, b, c, d, x[5], 5, -701558691); d = gg(d, a, b, c, x[10], 9, 38016083); c = gg(c, d, a, b, x[15], 14, -660478335); b = gg(b, c, d, a, x[4], 20, -405537848);
    a = gg(a, b, c, d, x[9], 5, 568446438); d = gg(d, a, b, c, x[14], 9, -1019803690); c = gg(c, d, a, b, x[3], 14, -187363961); b = gg(b, c, d, a, x[8], 20, 1163531501);
    a = gg(a, b, c, d, x[13], 5, -1444681467); d = gg(d, a, b, c, x[2], 9, -51403784); c = gg(c, d, a, b, x[7], 14, 1735328473); b = gg(b, c, d, a, x[12], 20, -1926607734);
    a = hh(a, b, c, d, x[5], 4, -378558); d = hh(d, a, b, c, x[8], 11, -2022574463); c = hh(c, d, a, b, x[11], 16, 1839030562); b = hh(b, c, d, a, x[14], 23, -35309556);
    a = hh(a, b, c, d, x[1], 4, -1530992060); d = hh(d, a, b, c, x[4], 11, 1272893353); c = hh(c, d, a, b, x[7], 16, -155497632); b = hh(b, c, d, a, x[10], 23, -1094730640);
    a = hh(a, b, c, d, x[13], 4, 681279174); d = hh(d, a, b, c, x[0], 11, -358537222); c = hh(c, d, a, b, x[3], 16, -722521979); b = hh(b, c, d, a, x[6], 23, 76029189);
    a = hh(a, b, c, d, x[9], 4, -640364487); d = hh(d, a, b, c, x[12], 11, -421815835); c = hh(c, d, a, b, x[15], 16, 530742520); b = hh(b, c, d, a, x[2], 23, -995338651);
    a = ii(a, b, c, d, x[0], 6, -198630844); d = ii(d, a, b, c, x[7], 10, 1126891415); c = ii(c, d, a, b, x[14], 15, -1416354905); b = ii(b, c, d, a, x[5], 21, -57434055);
    a = ii(a, b, c, d, x[12], 6, 1700485571); d = ii(d, a, b, c, x[3], 10, -1894986606); c = ii(c, d, a, b, x[10], 15, -1051523); b = ii(b, c, d, a, x[1], 21, -2054922799);
    a = ii(a, b, c, d, x[8], 6, 1873313359); d = ii(d, a, b, c, x[15], 10, -30611744); c = ii(c, d, a, b, x[6], 15, -1560198380); b = ii(b, c, d, a, x[13], 21, 1309151649);
    a = ii(a, b, c, d, x[4], 6, -145523070); d = ii(d, a, b, c, x[11], 10, -1120210379); c = ii(c, d, a, b, x[2], 15, 718787259); b = ii(b, c, d, a, x[9], 21, -343485551);
    a = add(a, oa); b = add(b, ob); c = add(c, oc); d = add(d, od);
  }
  const hex = (n) => [0, 8, 16, 24].map((s) => (((n >>> s) & 0xff) < 16 ? "0" : "") + ((n >>> s) & 0xff).toString(16)).join("");
  return hex(a) + hex(b) + hex(c) + hex(d);
}

// ======================== SKU / 短链 / 关键词解析 ========================

function extractSkuFromText(input) {
  if (!input) return null;
  const s = String(input);
  const patterns = [
    /(?:item(?:\.m)?\.jd\.(?:com|hk)\/(?:product\/|ware\/view\.action\?[^#\s]*wareId=))(\d{6,16})/i,
    /in\.m\.jd\.com\/product\/graphext\/(\d{6,16})\.html/i,
    /\/(\d{6,16})\.html/i,
    /[?&](?:skuId|sku|wareId|productId)=(\d{6,16})(?:&|$)/i,
    /"(?:skuId|wareId|sku)"\s*:\s*"?(\d{6,16})"?/,
    /^\s*(\d{6,16})\s*$/,
  ];
  for (const re of patterns) {
    const m = s.match(re);
    if (m && m[1]) return m[1];
  }
  return null;
}

async function resolveInput(rawInput) {
  const text = String(rawInput || "").trim();
  const direct = extractSkuFromText(text);
  if (direct) return { type: "sku", sku: direct, hintTitle: extractShareTitle(text) };

  const urlM = text.match(/https?:\/\/[^\s"'<>]+/i);
  if (urlM) {
    try {
      const resp = await $.httpFetch({ url: urlM[0], method: "GET", headers: { "User-Agent": UA_IOS_SAFARI } }, 4500);
      const loc = resp.headers && (resp.headers.Location || resp.headers.location || "");
      let sku = extractSkuFromText(loc) || extractSkuFromText(resp.body);
      if (!sku) {
        const hrlM = (resp.body || "").match(/var\s+hrl\s*=\s*['"]([^'"]+)['"]/);
        if (hrlM) {
          const r2 = await $.httpFetch({ url: hrlM[1], method: "GET", headers: { "User-Agent": UA_IOS_SAFARI } }, 4000);
          const loc2 = r2.headers && (r2.headers.Location || r2.headers.location || "");
          sku = extractSkuFromText(loc2) || extractSkuFromText(r2.body);
        }
      }
      if (sku) return { type: "sku", sku, hintTitle: extractShareTitle(text) };
    } catch (e) {
      logDiag("SHORT", "短链解析失败", e.message);
    }
    const shareTitle = extractShareTitle(text);
    if (shareTitle) return { type: "keyword", keyword: shareTitle };
    return null;
  }

  // 直接按商品型号关键词查历史价格与跨平台比价！
  if (text.length >= 2) return { type: "keyword", keyword: text };
  return null;
}

function extractShareTitle(text) {
  // 京东分享口令常为：「商品名」
  const m = String(text || "").match(/「([^」]{4,80})」/);
  return m ? m[1].trim() : "";
}

// ======================== 数据源核心（与 jd-price-pro.js 同步算法） ========================

function parseJdH5Html(html, sku) {
  if (!html || typeof html !== "string") return null;
  let price = null;
  const exactFloor = html.match(/"priceFloor"\s*:\s*\{\s*"fontFamily"\s*:\s*"JDZH-Regular-Price"[\s\S]{0,240}?"jdPrice"\s*:\s*"([0-9]+(?:\.[0-9]{1,2})?)"/);
  if (exactFloor) price = toPrice(exactFloor[1]);
  if (!price) {
    const saleM = html.match(/"salePrice"\s*:\s*"([0-9]+(?:\.[0-9]{1,2})?)"/);
    if (saleM) price = toPrice(saleM[1]);
  }
  if (!price) {
    const all = html.match(/"jdPrice"\s*:\s*"([0-9]+(?:\.[0-9]{1,2})?)"/g) || [];
    for (const seg of all) {
      const m = seg.match(/"([0-9]+(?:\.[0-9]{1,2})?)"/);
      if (m && toPrice(m[1])) { price = toPrice(m[1]); break; }
    }
  }
  let title = "";
  const skuNameM = html.match(/"skuName"\s*:\s*"((?:\\.|[^"\\])+)"/);
  if (skuNameM) { try { title = JSON.parse('"' + skuNameM[1] + '"'); } catch (_) { title = skuNameM[1]; } }
  if (!title) {
    const tm = html.match(/<title>([\s\S]*?)<\/title>/i);
    if (tm) title = tm[1].replace(/【图片\s*价格\s*品牌\s*评论】.*$/i, "").replace(/-京东\s*$/i, "").trim();
  }
  if (!price && /(?:京东验证|安全验证|访问验证|风险校验|系统繁忙|页面不存在)/.test(title)) return null;
  let image = "";
  const imgM = html.match(/"image"\s*:\s*\[\s*"([^"]+)"/);
  if (imgM) image = normalizeJdImage(imgM[1]);
  return { sku: String(sku), title: String(title || "").trim(), price, image, source: "京东H5实时价" };
}

async function fetchJdH5Product(sku, timeoutMs) {
  const resp = await $.httpFetch({ url: `https://item.m.jd.com/product/${sku}.html`, method: "GET", headers: { "User-Agent": UA_IOS_SAFARI, "Accept-Language": "zh-CN,zh;q=0.9" } }, timeoutMs || 4000);
  if (resp.status < 200 || resp.status >= 300 || !resp.body) throw new Error("JD H5 HTTP " + resp.status);
  return parseJdH5Html(resp.body, sku);
}

const MUTEX_WORDS = [
  "max", "ultra", "plus", "mini", "lite", "air", "se", "青春版", "尊享版", "顶配",
  "二手", "99新", "95新", "9成新", "8成新", "官翻", "翻新", "准新", "展示机",
  "美版", "港版", "日版", "韩版", "欧版", "有锁", "合约", "租机", "租用", "租赁",
  "保护壳", "手机壳", "保护套", "钢化膜", "贴膜", "水凝膜", "防窥膜", "镜头膜", "数据线",
  "充电线", "充电头", "充电器", "支架", "清洁笔", "挂绳", "防尘塞", "耳帽", "耳塞套",
  "配件", "华强北", "高仿", "平替", "整箱", "双箱", "礼盒", "套装", "以旧换新",
  "维修", "换电池", "内置电池", "电池", "后盖", "屏幕总成", "卡槽", "主板",
  "1935", "迎宾", "王子", "赖茅", "步步高升", "小酒", "试饮", "体验装", "小样", "定金", "预约金",
];

function cleanProductTitle(title) {
  return String(title || "")
    .replace(/【[^】]*】/g, " ").replace(/\[[^\]]*\]/g, " ").replace(/（[^）]*）/g, " ").replace(/\([^)]*\)/g, " ")
    .replace(/(?:京东自营|官方旗舰店|自营旗舰店|顺丰包邮|包邮|现货|正品|新品|支持移动联通电信5G|双卡双待|全网通|图片\s*价格\s*品牌\s*评论|-京东|需预约购买)/gi, " ")
    .replace(/[\/|｜,，、+＋]+/g, " ").replace(/\s+/g, " ").trim();
}

function buildSearchQueries(title) {
  const cleaned = cleanProductTitle(title);
  if (!cleaned) return [];
  const tokens = [];
  for (const t of cleaned.split(" ").filter(Boolean)) {
    if (tokens.length && tokens[tokens.length - 1].toLowerCase() === t.toLowerCase()) continue;
    if (/^[A-Z]\d{4}$/.test(t)) continue;
    tokens.push(t);
  }
  const normTokens = tokens.filter((t, i) => !(i === 0 && /^(?:apple|dyson|sony)$/i.test(t) && tokens[1] && /^(?:iphone|ipad|airpods|macbook|watch|wh-|wf-|v\d+)/i.test(tokens[1])));
  const useTokens = normTokens.length >= 2 ? normTokens : tokens;
  let primary = "";
  for (const t of useTokens) {
    if ((primary + " " + t).trim().length > 26 && primary.length >= 8) break;
    primary = (primary + " " + t).trim();
    if (useTokens.length > 4 && primary.split(" ").length >= 4 && primary.length >= 12) break;
  }
  primary = primary || cleaned.slice(0, 22);
  let broad = useTokens.slice(0, 3).join(" ").trim();
  if (broad.length > 18) broad = useTokens.slice(0, 2).join(" ").trim();
  const out = [primary];
  if (broad && broad.length >= 3 && broad.toLowerCase() !== primary.toLowerCase()) out.push(broad);
  return out;
}

function extractSpecs(text) {
  const s = String(text || "").toLowerCase();
  const storage = new Set(), vol = new Set(), modelMap = {};
  let m;
  const reSt = /(\d+)\s*(tb|gb|g)(?![a-z])/g;
  while ((m = reSt.exec(s)) !== null) {
    const val = m[1] + (m[2] === "g" ? "gb" : m[2]);
    if (val !== "5gb" && val !== "4gb") storage.add(val);
  }
  const reVol = /(\d+)\s*(ml|l)(?![a-z])/g;
  while ((m = reVol.exec(s)) !== null) vol.add(m[1] + m[2]);
  const reModel = /\b(iphone|ipad|watch|airpods|pixel|mate|pura|find|redmi|mi|xm|wh-1000xm|wf-1000xm|rtx|rx|v|g|s|k|m|z)\s*[- ]?(\d{1,4})\b/g;
  while ((m = reModel.exec(s)) !== null) {
    const pref = m[1].replace(/^wh-1000|^wf-1000/, "");
    if (!modelMap[pref]) modelMap[pref] = new Set();
    modelMap[pref].add(m[2]);
  }
  return { storage, vol, modelMap, multi: /[x×\*]\s*[2-9]|[2-9]\d*\s*(?:瓶|箱|支|台|个装|件装|双瓶|提装)/.test(s) };
}

function hasIntersection(a, b) { for (const x of a) if (b.has(x)) return true; return false; }
function parseDealPrice(s) { const m = String(s || "").match(/([0-9]+(?:\.[0-9]{1,2})?)\s*(?:元|块|￥|¥)?/); return m ? toPrice(m[1]) : null; }
function normalizeMallName(raw) {
  const s = String(raw || "");
  if (/京东全球购|京东国际/.test(s)) return "京东国际";
  if (/京东/.test(s)) return "京东";
  if (/拼多多/.test(s)) return "拼多多";
  if (/天猫超市/.test(s)) return "天猫超市";
  if (/天猫国际/.test(s)) return "天猫国际";
  if (/天猫|淘宝/.test(s)) return "天猫/淘宝";
  if (/抖音/.test(s)) return "抖音商城";
  if (/唯品会/.test(s)) return "唯品会";
  return s.slice(0, 8);
}

function filterAndAlignRows(rows, srcTitle, currentPrice) {
  if (!Array.isArray(rows) || !rows.length) return [];
  const srcLower = String(srcTitle || "").toLowerCase();
  const srcSpec = extractSpecs(srcLower);
  const srcHasPro = /\bpro\b/.test(srcLower);
  const qWords = (buildSearchQueries(srcTitle)[0] || "").toLowerCase().split(/\s+/).filter((w) => w.length >= 2);
  const rawMatched = [];
  for (const row of rows) {
    if (!row || !row.article_title) continue;
    const t = String(row.article_title), tl = t.toLowerCase(), pText = String(row.article_price || "");
    const p = parseDealPrice(pText);
    if (!p) continue;
    if (currentPrice && currentPrice >= 30 && (p < currentPrice * 0.34 || p > currentPrice * 1.78)) continue;
    if (MUTEX_WORDS.some((w) => tl.includes(w) && !srcLower.includes(w))) continue;
    if (/\bpro\b/.test(tl) && !srcHasPro) continue;
    if (/适用/.test(t) && !/适用/.test(srcLower)) continue;
    if (/(?:^|\s)租(?:\s|$)|月租|日租/.test(t) && !/租/.test(srcLower)) continue;
    const rowSpec = extractSpecs(tl);
    if (srcSpec.storage.size && rowSpec.storage.size && !hasIntersection(srcSpec.storage, rowSpec.storage)) continue;
    if (srcSpec.vol.size && rowSpec.vol.size && !hasIntersection(srcSpec.vol, rowSpec.vol)) continue;
    if (rowSpec.multi && !srcSpec.multi) continue;
    let modelConflict = false;
    for (const pref of Object.keys(srcSpec.modelMap)) {
      if (rowSpec.modelMap[pref] && rowSpec.modelMap[pref].size) {
        for (const n of rowSpec.modelMap[pref]) if (!srcSpec.modelMap[pref].has(n)) { modelConflict = true; break; }
      }
      if (modelConflict) break;
    }
    if (modelConflict) continue;
    const normT = tl.replace(/苹果/g, "apple").replace(/索尼/g, "sony").replace(/戴森/g, "dyson").replace(/小米/g, "xiaomi").replace(/华为/g, "huawei").replace(/三星/g, "samsung");
    let hits = 0;
    for (const w of qWords) {
      const nw = w.replace(/苹果/g, "apple").replace(/索尼/g, "sony").replace(/戴森/g, "dyson").replace(/小米/g, "xiaomi").replace(/华为/g, "huawei").replace(/三星/g, "samsung");
      if (tl.includes(w) || normT.includes(nw)) hits++;
    }
    const overlap = qWords.length ? hits / qWords.length : 0.5;
    if (qWords.length >= 2 && overlap < 0.32) continue;

    const tsSec = Number(row.publish_date_lt) || 0;
    const d = tsSec > 1e8 ? formatDate(tsSec * 1000) : "";
    const tags = Array.isArray(row.article_tag_arr) ? row.article_tag_arr : [];
    const picks = [];
    if (tags.some((x) => /国补/.test(x)) || /国补|政府补贴/.test(pText)) picks.push("国补");
    if (tags.some((x) => /绝对值|历史低价/.test(x))) picks.push("绝对值");
    if (/需用券|用券|满减/.test(pText)) picks.push("用券");
    if (/百亿补贴/.test(pText) || tags.some((x) => /百亿补贴/.test(x))) picks.push("百亿补贴");

    rawMatched.push({
      d, ts: tsSec * 1000, p,
      note: picks.slice(0, 2).join("·") || pText.replace(/^过期\s*\|\s*/, "").slice(0, 18),
      priceText: pText.replace(/^过期\s*\|\s*/, "").trim() || fmtYuan(p),
      mall: String(row.article_mall || ""), date: d ? d.slice(5) : String(row.article_date || ""),
      title: t.slice(0, 68), url: String(row.article_url || ""),
      image: normalizeJdImage(row.article_pic || ""),
      worthy: Number(row.article_worthy) || 0, unworthy: Number(row.article_unworthy) || 0,
      expired: Boolean(row.article_is_timeout) || /过期|售罄/.test(pText), overlap,
    });
  }
  if (rawMatched.length < 4) return rawMatched;
  const sp = rawMatched.map((x) => x.p).sort((a, b) => a - b);
  const med = sp[Math.floor(sp.length / 2)];
  return rawMatched.filter((x) => x.p >= med * 0.58 && x.p <= med * 1.65);
}

function dedupeSortPoints(points) {
  const byDay = {};
  for (const pt of points) {
    if (!pt || !pt.d || !pt.p) continue;
    const cur = byDay[pt.d];
    if (!cur || pt.p < cur.p || (!cur.note && pt.note)) {
      byDay[pt.d] = { d: pt.d, p: pt.p, note: pt.note || (cur && cur.note) || "", url: pt.url || (cur && cur.url) || "" };
    }
  }
  return Object.keys(byDay).sort().map((d) => byDay[d]);
}

async function smzdmList(params, timeoutMs) {
  const qs = Object.keys(params).map((k) => encodeURIComponent(k) + "=" + encodeURIComponent(String(params[k]))).join("&");
  const resp = await $.httpFetch({ url: "https://api.smzdm.com/v1/list?" + qs, method: "GET", headers: { "User-Agent": UA_SMZDM } }, timeoutMs || 3500);
  if (resp.status < 200 || resp.status >= 300) throw new Error("SMZDM HTTP " + resp.status);
  const data = (JSON.parse(resp.body) || {}).data;
  if (!data || typeof data !== "object" || Array.isArray(data)) return { total: 0, rows: [] };
  return { total: Number(data.total_num) || 0, rows: Array.isArray(data.rows) ? data.rows : [] };
}

async function fetchSmzdmDualEngine(title, currentPrice, deadline) {
  const queries = buildSearchQueries(title);
  if (!queries.length) return { source: "值得买实付引擎", query: "", fetchedAt: Date.now(), points: [], mallCompare: [], deals: [], error: "关键词为空" };
  const primaryQ = queries[0];
  const rem = () => Math.max(1200, Math.min(3600, deadline - Date.now()));

  const [jdPage1, allPage1] = await Promise.all([
    smzdmList({ keyword: primaryQ, type: "youhui", mall_id: "183", limit: 100, offset: 0 }, rem()).catch(() => ({ total: 0, rows: [] })),
    smzdmList({ keyword: primaryQ, type: "home", limit: 40, offset: 0 }, rem()).catch(() => ({ total: 0, rows: [] })),
  ]);

  let usedQuery = primaryQ;
  let jdAligned = filterAndAlignRows(jdPage1.rows, title, currentPrice);
  let allAligned = filterAndAlignRows(allPage1.rows, title, currentPrice);

  if (jdPage1.rows.length >= 90 && jdAligned.length >= 5 && Date.now() + 1800 < deadline) {
    const oldest = jdAligned.map((x) => x.d).filter(Boolean).sort()[0];
    if (oldest && oldest > daysAgoStr(150)) {
      const jump = Math.min(Math.max(100, Math.floor(jdPage1.total * 0.35)), 260);
      try {
        const p2 = await smzdmList({ keyword: primaryQ, type: "youhui", mall_id: "183", limit: 60, offset: jump }, rem());
        if (p2.rows.length) jdAligned = filterAndAlignRows(jdPage1.rows.concat(p2.rows), title, currentPrice);
      } catch (_) {}
    }
  }
  if (jdAligned.length < 3 && queries[1] && Date.now() + 1600 < deadline) {
    try {
      const [bJd, bAll] = await Promise.all([
        smzdmList({ keyword: queries[1], type: "youhui", mall_id: "183", limit: 80, offset: 0 }, rem()).catch(() => ({ total: 0, rows: [] })),
        smzdmList({ keyword: queries[1], type: "home", limit: 35, offset: 0 }, rem()).catch(() => ({ total: 0, rows: [] })),
      ]);
      const b1 = filterAndAlignRows(bJd.rows, title, currentPrice);
      const b2 = filterAndAlignRows(bAll.rows, title, currentPrice);
      if (b1.length > jdAligned.length) { jdAligned = b1; usedQuery = queries[1]; }
      if (b2.length > allAligned.length) allAligned = b2;
    } catch (_) {}
  }

  const jdFromHome = allAligned.filter((x) => x.mall === "京东");
  const points = dedupeSortPoints(jdAligned.concat(jdFromHome).filter((x) => x.d));

  let anchorPrice = toPrice(currentPrice);
  if (!anchorPrice && points.length) {
    const sp = points.map((x) => x.p).sort((a, b) => a - b);
    anchorPrice = sp[Math.floor(sp.length / 2)];
  }
  const cleanAll = anchorPrice
    ? allAligned.filter((x) => x.p >= anchorPrice * 0.42 && x.p <= anchorPrice * 1.65)
    : allAligned;

  const d90 = daysAgoStr(90), byMall = {};
  for (const item of cleanAll.concat(jdAligned.slice(0, 20))) {
    if (!item.mall || (item.d && item.d < d90)) continue;
    if (anchorPrice && (item.p < anchorPrice * 0.42 || item.p > anchorPrice * 1.65)) continue;
    const mk = normalizeMallName(item.mall);
    if (!byMall[mk] || item.p < byMall[mk].p) {
      byMall[mk] = { mall: mk, price: item.p, priceText: item.priceText, date: item.date, d: item.d, url: item.url, title: item.title, expired: item.expired };
    }
  }
  const mallCompare = Object.keys(byMall).map((k) => byMall[k]).sort((a, b) => a.price - b.price).slice(0, 6);

  const deals = cleanAll
    .concat(jdAligned.slice(0, 10))
    .filter((v, i, arr) => arr.findIndex((x) => x.url === v.url) === i)
    .map((x) => {
      const ratio = x.worthy + x.unworthy > 0 ? x.worthy / (x.worthy + x.unworthy) : 0.6;
      const pScore = currentPrice ? Math.max(0, 1 - x.p / (currentPrice * 1.4)) : 0.5;
      return Object.assign({ _s: x.overlap * 40 + pScore * 25 + ratio * 20 + (x.expired ? 0 : 15) }, x);
    })
    .sort((a, b) => b._s - a._s)
    .slice(0, 6)
    .map(({ _s, overlap, ts, ...rest }) => rest);

  return {
    source: "值得买实付引擎", query: usedQuery, fetchedAt: Date.now(), points, mallCompare, deals,
    coverImage: (deals[0] && deals[0].image) || (jdAligned[0] && jdAligned[0].image) || "",
    error: points.length || deals.length ? null : "全网暂未收录该长尾款爆料（已自动启用本机精准追踪）",
  };
}

function minInPoints(points, since) {
  let best = null;
  for (const pt of points) {
    if (since && pt.d < since) continue;
    if (!best || pt.p < best.p || (pt.p === best.p && pt.d > best.d)) best = { p: pt.p, d: pt.d, note: pt.note || "", url: pt.url || "" };
  }
  return best;
}
function promoWindowMin(points, sMD, eMD) {
  let yr = null, best = null;
  for (let i = points.length - 1; i >= 0; i--) {
    const pt = points[i], md = pt.d.slice(5), y = pt.d.slice(0, 4);
    if (md >= sMD && md <= eMD) {
      if (!yr) yr = y;
      if (y !== yr) break;
      if (!best || pt.p < best.p) best = { p: pt.p, d: pt.d, note: pt.note || "", url: pt.url || "" };
    }
  }
  return best;
}

function analyzePrices(currentPrice, historyPoints, localPoints, mallCompare) {
  const merged = dedupeSortPoints([].concat(historyPoints || []).concat(localPoints || []));
  const cheapestMall = Array.isArray(mallCompare) && mallCompare.length ? mallCompare[0] : null;
  const otherMallCheaper = cheapestMall && currentPrice && cheapestMall.mall !== "京东" && cheapestMall.price < currentPrice * 0.96 ? cheapestMall : null;

  if (!merged.length) {
    return { grade: "unknown", badge: "📌 本地首录", verdict: otherMallCheaper ? `${otherMallCheaper.mall} 近期低至${fmtYuan(otherMallCheaper.price)}` : "已记录起点价，持续逛商品或定时盯盘将自动沉淀曲线", inflated: false, inflatedReason: "", percentile: null, pointCount: 0, stats: { cheapestMall } };
  }
  const allMin = minInPoints(merged, null), d30Min = minInPoints(merged, daysAgoStr(30)), d90Min = minInPoints(merged, daysAgoStr(90)), d180Min = minInPoints(merged, daysAgoStr(180)), d365Min = minInPoints(merged, daysAgoStr(365));
  const p618 = promoWindowMin(merged, "05-30", "06-20"), p1111 = promoWindowMin(merged, "10-30", "11-12");
  const sorted = merged.map((x) => x.p).sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)];
  const avg = Math.round((sorted.reduce((s, v) => s + v, 0) / sorted.length) * 100) / 100;
  const cur = toPrice(currentPrice) || merged[merged.length - 1].p;
  const percentile = sorted.length >= 2 ? Math.round((sorted.filter((v) => v <= cur).length / sorted.length) * 100) : null;

  let inflated = false, inflatedReason = "";
  if (cur && merged.length >= 7) {
    const rec = merged.filter((pt) => pt.d >= daysAgoStr(30)), ear = merged.filter((pt) => pt.d >= daysAgoStr(75) && pt.d < daysAgoStr(30));
    if (rec.length >= 3 && ear.length >= 3) {
      const ep = ear.map((x) => x.p).sort((a, b) => a - b), preBase = ep[Math.floor(ep.length / 2)];
      let peak = rec[0];
      for (const pt of rec) if (pt.p > peak.p) peak = pt;
      if (peak.p >= preBase * 1.08 && cur <= peak.p * 0.96 && cur >= preBase * 1.02) {
        inflated = true;
        inflatedReason = `疑似先涨后降：近期先涨至${fmtYuan(peak.p)}(${peak.d})再降至${fmtYuan(cur)}，仍高于前期常态价${fmtYuan(preBase)}`;
      }
    }
  }

  let grade = "normal", badge = "🟡 常态区间", verdict = "";
  if (merged.length === 1) {
    grade = "unknown"; badge = "📌 本地首录";
    verdict = otherMallCheaper ? `${otherMallCheaper.mall} 近期低至${fmtYuan(otherMallCheaper.price)}` : "已开启本机精准追踪";
  } else {
    const histOnly = merged.filter((pt) => pt.d < todayStr());
    const d90Hist = minInPoints(histOnly, daysAgoStr(90));
    const refBase = (d90Hist && d90Hist.p) || allMin.p;
    const refLabel = d90Hist ? "近90天京东低价" : "历史低价";
    if (cur <= allMin.p * 1.02 && (percentile === null || percentile <= 35)) { grade = "low"; badge = "🔥 历史好价"; verdict = `接近/击穿京东实付史低${fmtYuan(allMin.p)}，值得直接冲`; }
    else if (inflated) { grade = "high"; badge = "⚠️ 先涨后降"; verdict = inflatedReason; }
    else if ((cur <= refBase * 1.04 || (percentile !== null && percentile <= 22)) && (percentile === null || percentile <= 45)) { grade = "good"; badge = "🟢 近期低位"; verdict = `处于历史低位(前${percentile || 20}%)，低于均价${fmtYuan(avg)}`; }
    else if (cur >= refBase * 1.15 || cur >= median * 1.08) { grade = "high"; badge = "🔴 偏高预警"; verdict = `比${refLabel}${fmtYuan(refBase)}高出${Math.round(((cur - refBase) / refBase) * 100)}%，建议盯盘或看券`; }
    else { grade = "normal"; badge = "🟡 常态区间"; verdict = `距历史低价${fmtYuan(allMin.p)}差${fmtYuan(Math.max(0, cur - allMin.p))}，可凑单/蹲国补`; }
    if (otherMallCheaper && grade !== "low") verdict += `；另 ${otherMallCheaper.mall} 曾低至${fmtYuan(otherMallCheaper.price)}`;
  }
  return { grade, badge, verdict, inflated, inflatedReason, percentile, pointCount: merged.length, stats: { allMin, d30Min, d90Min, d180Min, d365Min, p618, p1111, median, avg, cheapestMall } };
}

async function queryBySkuOrKeyword(resolved, forceRefresh) {
  const cfg = getCfg();
  const deadline = Date.now() + 8500;

  if (resolved.type === "keyword") {
    const kw = resolved.keyword;
    const smzdm = await fetchSmzdmDualEngine(kw, null, deadline);
    const pts = smzdm.points || [];
    const latestP = pts.length ? pts[pts.length - 1].p : (smzdm.deals[0] && smzdm.deals[0].price) || null;
    const analysis = analyzePrices(latestP, pts, [], smzdm.mallCompare || []);
    return {
      sku: "kw:" + md5(kw).slice(0, 10),
      isKeyword: true,
      title: kw,
      image: smzdm.coverImage || "",
      currentPrice: latestP,
      priceSource: "全网近期参考价",
      updatedAt: Date.now(),
      localPoints: [],
      smzdm,
      external: { source: "值得买实付引擎", fetchedAt: smzdm.fetchedAt, points: pts, error: smzdm.error },
      analysis,
    };
  }

  const sku = resolved.sku;
  const existing = $.readJSON(KEYS.ITEM_PREFIX + sku, null) || { sku, title: "", image: "", currentPrice: null, localPoints: [], smzdm: null };
  let h5 = null;
  try { h5 = await fetchJdH5Product(sku, 3800); } catch (e) { logDiag("PANEL", "H5取价失败 " + sku, e.message); }
  const title = (h5 && h5.title) || resolved.hintTitle || existing.title || "京东商品 " + sku;
  const currentPrice = (h5 && h5.price) || existing.currentPrice || null;
  const image = (h5 && h5.image) || existing.image || "";

  if (currentPrice) {
    if (!Array.isArray(existing.localPoints)) existing.localPoints = [];
    const d = todayStr();
    const idx = existing.localPoints.findIndex((pt) => pt.d === d);
    if (idx >= 0) existing.localPoints[idx].p = Math.min(existing.localPoints[idx].p, currentPrice);
    else existing.localPoints.push({ d, p: currentPrice });
  }

  const cacheMs = Math.max(1, cfg.cacheHours || 4) * 3600000;
  const needSmzdm = title && !/^京东商品 \d+$/.test(title) && (forceRefresh || !existing.smzdm || !existing.smzdm.fetchedAt || Date.now() - existing.smzdm.fetchedAt > cacheMs);
  const smzdm = needSmzdm
    ? await fetchSmzdmDualEngine(title, currentPrice, deadline).catch((e) => ({ source: "值得买实付引擎", fetchedAt: Date.now(), query: "", points: [], mallCompare: [], deals: [], error: e.message }))
    : existing.smzdm || { source: "值得买实付引擎", fetchedAt: 0, query: "", points: [], mallCompare: [], deals: [] };

  const histPts = (smzdm && smzdm.points) || [];
  const snap = {
    sku, title, image: image || (smzdm && smzdm.coverImage) || "", currentPrice,
    priceSource: h5 && h5.price ? "京东H5实时价" : existing.priceSource || "",
    updatedAt: Date.now(), localPoints: existing.localPoints || [], smzdm,
    external: { source: "值得买实付引擎", fetchedAt: (smzdm && smzdm.fetchedAt) || Date.now(), points: histPts, error: smzdm && smzdm.error },
    analysis: analyzePrices(currentPrice, histPts, existing.localPoints, (smzdm && smzdm.mallCompare) || []),
  };

  $.write(snap, KEYS.ITEM_PREFIX + sku);
  let idx = $.readJSON(KEYS.HIST_IDX, []);
  idx = [sku].concat(idx.filter((x) => x !== sku)).slice(0, 150);
  $.write(idx, KEYS.HIST_IDX);
  let recent = $.readJSON(KEYS.RECENT, []);
  recent = [{ sku, title: snap.title, image: snap.image, price: snap.currentPrice, allMin: snap.analysis.stats && snap.analysis.stats.allMin ? snap.analysis.stats.allMin.p : null, badge: snap.analysis.badge, at: Date.now() }].concat(recent.filter((r) => r && r.sku !== sku)).slice(0, 30);
  $.write(recent, KEYS.RECENT);
  return snap;
}

// ======================== API 路由 ========================

function jsonResp(status, data) {
  return { response: { status, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }, body: JSON.stringify(data) } };
}
function htmlResp(html) {
  return { response: { status: 200, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" }, body: html } };
}
function getChannelStatus() {
  const mmbWeb = $.readJSON(KEYS.MMB_WEB, null);
  const idx = $.readJSON(KEYS.HIST_IDX, []);
  const watch = $.readJSON(KEYS.WATCH, []);
  return {
    version: VERSION,
    mmbWeb: { ready: Boolean(mmbWeb && (mmbWeb.authorization || mmbWeb.cookie)), capturedAt: mmbWeb ? mmbWeb.capturedAt : 0 },
    localCount: Array.isArray(idx) ? idx.length : 0,
    watchCount: Array.isArray(watch) ? watch.length : 0,
  };
}

async function handleApi(path, url, method, reqBody) {
  const q = parseQuery(url);

  if (path === "/api/bootstrap") {
    const sku = q.sku ? extractSkuFromText(q.sku) : null;
    const item = sku ? $.readJSON(KEYS.ITEM_PREFIX + sku, null) : null;
    return jsonResp(200, { ok: true, cfg: getCfg(), status: getChannelStatus(), item, recent: $.readJSON(KEYS.RECENT, []), watch: $.readJSON(KEYS.WATCH, []), diag: $.readJSON(KEYS.DIAG, []) });
  }

  if (path === "/api/query") {
    const rawQ = q.q || q.sku || "";
    const force = q.force === "1" || q.force === "true";
    const resolved = await resolveInput(rawQ);
    if (!resolved) return jsonResp(200, { ok: false, msg: "请输入京东商品链接、SKU 或商品型号关键词" });
    const item = await queryBySkuOrKeyword(resolved, force);
    return jsonResp(200, { ok: true, item, recent: $.readJSON(KEYS.RECENT, []), status: getChannelStatus() });
  }

  if (path === "/api/watch" && method === "POST") {
    let body = {};
    try { body = JSON.parse(reqBody || "{}"); } catch (_) {}
    let list = $.readJSON(KEYS.WATCH, []);
    if (!Array.isArray(list)) list = [];

    if (body.action === "remove" && body.sku) {
      list = list.filter((x) => x.sku !== String(body.sku));
      $.write(list, KEYS.WATCH);
      return jsonResp(200, { ok: true, watch: list });
    }
    if (body.action === "check_all") {
      const results = [];
      for (let i = 0; i < list.length; i++) {
        if (i > 0) await new Promise((r) => setTimeout(r, 1000));
        const w = Object.assign({}, list[i]);
        try {
          const h5 = await fetchJdH5Product(w.sku, 4000);
          if (h5 && h5.price) {
            w.lastPrice = h5.price; w.checkedAt = Date.now();
            if (h5.title) w.title = h5.title;
            if (h5.image) w.image = h5.image;
            w.minPrice = w.minPrice ? Math.min(w.minPrice, h5.price) : h5.price;
          }
        } catch (e) { w.lastErr = e.message; }
        results.push(w);
      }
      $.write(results, KEYS.WATCH);
      return jsonResp(200, { ok: true, watch: results });
    }
    const sku = extractSkuFromText(body.sku);
    if (!sku) return jsonResp(200, { ok: false, msg: "关键词搜索模式不支持盯盘，请用具体京东 SKU 添加" });
    const snap = $.readJSON(KEYS.ITEM_PREFIX + sku, null);
    const cur = toPrice(body.currentPrice) || (snap && snap.currentPrice) || null;
    const target = toPrice(body.targetPrice);
    const idx = list.findIndex((x) => x.sku === sku);
    const entry = {
      sku, title: body.title || (snap && snap.title) || "京东商品 " + sku, image: body.image || (snap && snap.image) || "",
      targetPrice: target, basePrice: idx >= 0 ? list[idx].basePrice || cur : cur, lastPrice: cur,
      minPrice: idx >= 0 && list[idx].minPrice && cur ? Math.min(list[idx].minPrice, cur) : cur,
      addedAt: idx >= 0 ? list[idx].addedAt : Date.now(), checkedAt: Date.now(),
    };
    if (idx >= 0) list[idx] = entry; else list.unshift(entry);
    $.write(list.slice(0, 50), KEYS.WATCH);
    return jsonResp(200, { ok: true, watch: list.slice(0, 50) });
  }

  if (path === "/api/config" && method === "POST") {
    let body = {};
    try { body = JSON.parse(reqBody || "{}"); } catch (_) {}
    if (body.action === "clear_mmb_web") { $.write("", KEYS.MMB_WEB); return jsonResp(200, { ok: true, status: getChannelStatus() }); }
    if (body.action === "clear_cache") {
      const idx = $.readJSON(KEYS.HIST_IDX, []);
      const watchSet = new Set(($.readJSON(KEYS.WATCH, []) || []).map((w) => w.sku));
      for (const s of idx) if (!watchSet.has(s)) $.write("", KEYS.ITEM_PREFIX + s);
      $.write(idx.filter((s) => watchSet.has(s)), KEYS.HIST_IDX);
      $.write([], KEYS.RECENT);
      $.write({}, KEYS.DEBOUNCE);
      return jsonResp(200, { ok: true, status: getChannelStatus() });
    }
    if (body.action === "clear_diag") { $.write([], KEYS.DIAG); return jsonResp(200, { ok: true, diag: [] }); }
    const next = Object.assign({}, getCfg(), body.cfg || {});
    $.write(next, KEYS.CFG);
    return jsonResp(200, { ok: true, cfg: next });
  }

  if (path === "/api/selftest") {
    const out = { smzdmHistory: {}, crossMall: {}, jdH5: {} };
    const t0 = Date.now();
    try {
      const res = await fetchSmzdmDualEngine("索尼 WH-1000XM5 头戴式无线降噪耳机", 1599, Date.now() + 6000);
      out.smzdmHistory = { ok: res.points.length >= 5, ms: Date.now() - t0, detail: `拉取 ${res.points.length} 天京东实付历史点` };
      out.crossMall = { ok: res.mallCompare.length >= 2, ms: Date.now() - t0, detail: res.mallCompare.map((m) => `${m.mall}${fmtYuan(m.price)}`).join(" / ") || "无跨平台" };
    } catch (e) {
      out.smzdmHistory = { ok: false, ms: Date.now() - t0, detail: e.message };
      out.crossMall = { ok: false, ms: 0, detail: "跳过" };
    }
    const t1 = Date.now();
    try {
      const h5 = await fetchJdH5Product("100038004353", 3800);
      out.jdH5 = { ok: Boolean(h5 && h5.price), ms: Date.now() - t1, detail: h5 ? `${fmtYuan(h5.price)} · ${(h5.title || "").slice(0, 18)}` : "短时限频（App内逛商品不受影响）" };
    } catch (e) {
      out.jdH5 = { ok: false, ms: Date.now() - t1, detail: e.message };
    }
    logDiag("TEST", "v2.0 全链路自检", `历史=${out.smzdmHistory.ok} 跨平台=${out.crossMall.ok} H5=${out.jdH5.ok}`);
    return jsonResp(200, { ok: true, result: out });
  }

  return jsonResp(404, { ok: false, msg: "Unknown endpoint" });
}

// ======================== HTML5 交互式仪表盘 v2.0 ========================

function renderPanelHtml() {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no,viewport-fit=cover" />
<meta name="apple-mobile-web-app-capable" content="yes" />
<meta name="apple-mobile-web-app-title" content="京东比价Pro" />
<title>JD Price Pro v2 · 零慢买全网比价</title>
<style>
:root{
  --bg:#f4f5f7;--card:#ffffff;--card2:#f8fafc;--text:#0f172a;--sub:#64748b;--border:#e2e8f0;
  --accent:#e11d48;--accent-soft:rgba(225,29,72,.1);--green:#16a34a;--green-soft:rgba(22,163,74,.12);
  --amber:#d97706;--amber-soft:rgba(217,119,6,.12);--blue:#2563eb;--blue-soft:rgba(37,99,235,.12);
  --shadow:0 4px 18px rgba(15,23,42,.06);--radius:16px;
}
@media(prefers-color-scheme:dark){
  :root{
    --bg:#0b0f19;--card:#131a2a;--card2:#1a2338;--text:#f1f5f9;--sub:#94a3b8;--border:#23304a;
    --accent:#fb7185;--accent-soft:rgba(251,113,133,.15);--green:#4ade80;--green-soft:rgba(74,222,128,.14);
    --amber:#fbbf24;--amber-soft:rgba(251,191,36,.14);--blue:#60a5fa;--blue-soft:rgba(96,165,250,.15);
    --shadow:0 8px 24px rgba(0,0,0,.35);
  }
}
*{box-sizing:border-box;-webkit-tap-highlight-color:transparent;}
body{margin:0;padding:env(safe-area-inset-top) 0 calc(78px + env(safe-area-inset-bottom));background:var(--bg);color:var(--text);font-family:-apple-system,BlinkMacSystemFont,"SF Pro Text","PingFang SC",sans-serif;font-size:14px;line-height:1.5;}
.wrap{max-width:560px;margin:0 auto;padding:12px 14px;}
.topbar{display:flex;align-items:center;justify-content:space-between;margin-bottom:12px;}
.brand{display:flex;align-items:center;gap:8px;font-weight:800;font-size:18px;letter-spacing:-.2px;}
.brand-dot{width:10px;height:10px;border-radius:50%;background:linear-gradient(135deg,#e11d48,#f97316);box-shadow:0 0 10px rgba(225,29,72,.6);}
.ver{font-size:11px;padding:2px 8px;border-radius:99px;background:var(--green-soft);color:var(--green);font-weight:700;}
.search-bar{display:flex;gap:8px;background:var(--card);padding:6px;border-radius:14px;border:1px solid var(--border);box-shadow:var(--shadow);margin-bottom:14px;}
.search-bar input{flex:1;border:none;background:transparent;color:var(--text);font-size:14px;padding:8px 10px;outline:none;min-width:0;}
.btn{border:none;border-radius:11px;padding:9px 14px;font-weight:600;font-size:13px;cursor:pointer;display:inline-flex;align-items:center;justify-content:center;gap:5px;transition:transform .1s;}
.btn:active{transform:scale(.96);}
.btn-pri{background:linear-gradient(135deg,#e11d48,#f43f5e);color:#fff;}
.btn-sub{background:var(--card2);color:var(--text);border:1px solid var(--border);}
.btn-sm{padding:6px 10px;font-size:12px;border-radius:9px;}
.card{background:var(--card);border:1px solid var(--border);border-radius:var(--radius);padding:14px;box-shadow:var(--shadow);margin-bottom:12px;}
.card-title{font-weight:700;font-size:14px;margin:0 0 10px;display:flex;align-items:center;justify-content:space-between;gap:8px;}
.prod-head{display:flex;gap:12px;align-items:flex-start;}
.prod-img{width:76px;height:76px;border-radius:12px;object-fit:cover;background:var(--card2);border:1px solid var(--border);flex-shrink:0;}
.prod-title{font-weight:700;font-size:14px;line-height:1.38;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;margin-bottom:6px;}
.price-row{display:flex;align-items:baseline;gap:8px;flex-wrap:wrap;}
.cur-price{font-size:26px;font-weight:800;color:var(--accent);letter-spacing:-.5px;}
.badge{font-size:12px;font-weight:700;padding:3px 9px;border-radius:99px;}
.b-low,.b-good{background:var(--green-soft);color:var(--green);}
.b-normal{background:var(--amber-soft);color:var(--amber);}
.b-high{background:var(--accent-soft);color:var(--accent);}
.b-unknown{background:var(--blue-soft);color:var(--blue);}
.verdict{margin-top:10px;padding:10px 12px;border-radius:11px;background:var(--card2);font-size:13px;border-left:3px solid var(--blue);}
.verdict.v-low,.verdict.v-good{border-left-color:var(--green);}
.verdict.v-high{border-left-color:var(--accent);}
.verdict.v-normal{border-left-color:var(--amber);}
.actions{display:flex;gap:8px;margin-top:12px;flex-wrap:wrap;}
.actions .btn{flex:1;min-width:92px;}
.range-tabs{display:flex;gap:5px;}
.rtab{padding:4px 8px;border-radius:8px;font-size:11px;font-weight:600;border:1px solid var(--border);background:transparent;color:var(--sub);cursor:pointer;}
.rtab.active{background:var(--accent);border-color:var(--accent);color:#fff;}
.chart-box{position:relative;margin-top:6px;user-select:none;touch-action:pan-y;}
.chart-tip{display:flex;justify-content:space-between;align-items:center;font-size:12px;color:var(--sub);min-height:24px;margin-bottom:4px;gap:8px;}
.chart-tip strong{color:var(--text);font-size:13px;white-space:nowrap;}
.chart-tip a{color:var(--blue);text-decoration:none;font-weight:600;font-size:11px;}
.grid{display:grid;grid-template-columns:repeat(3,1fr);gap:8px;}
.stat{background:var(--card2);border-radius:11px;padding:9px 8px;text-align:center;border:1px solid var(--border);}
.stat .k{font-size:11px;color:var(--sub);}
.stat .v{font-size:15px;font-weight:800;margin-top:2px;}
.stat .d{font-size:10px;color:var(--sub);margin-top:1px;}
.mall-grid{display:grid;grid-template-columns:repeat(2,1fr);gap:8px;}
.mall-card{display:block;text-decoration:none;color:inherit;padding:10px;border-radius:12px;background:var(--card2);border:1px solid var(--border);position:relative;}
.mall-card.best{border-color:var(--green);background:var(--green-soft);}
.mall-name{font-size:12px;font-weight:700;display:flex;justify-content:space-between;align-items:center;}
.mall-price{font-size:18px;font-weight:800;color:var(--accent);margin-top:3px;}
.mall-card.best .mall-price{color:var(--green);}
.mall-sub{font-size:11px;color:var(--sub);margin-top:2px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}
.deal{display:block;text-decoration:none;color:inherit;padding:10px;border-radius:11px;background:var(--card2);border:1px solid var(--border);margin-bottom:8px;}
.deal:last-child{margin-bottom:0;}
.deal-top{display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:4px;}
.deal-p{font-weight:800;color:var(--accent);font-size:15px;}
.deal-meta{font-size:11px;color:var(--sub);}
.deal-t{font-size:13px;line-height:1.35;}
.links-row{display:grid;grid-template-columns:repeat(2,1fr);gap:8px;}
.links-row a{text-decoration:none;text-align:center;padding:9px;border-radius:11px;background:var(--card2);color:var(--text);border:1px solid var(--border);font-size:12px;font-weight:600;}
.list-item{display:flex;gap:10px;align-items:center;padding:10px;border-radius:12px;background:var(--card2);border:1px solid var(--border);margin-bottom:8px;cursor:pointer;}
.list-item img{width:50px;height:50px;border-radius:10px;object-fit:cover;background:var(--card);flex-shrink:0;}
.list-item .info{flex:1;min-width:0;}
.list-item .t{font-weight:600;font-size:13px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}
.list-item .m{font-size:12px;color:var(--sub);display:flex;gap:8px;align-items:center;margin-top:3px;}
.row{display:flex;align-items:center;justify-content:space-between;padding:10px 0;border-bottom:1px solid var(--border);gap:10px;}
.row:last-child{border-bottom:none;}
.row .desc{font-size:11px;color:var(--sub);margin-top:2px;}
.pill-ok{color:var(--green);background:var(--green-soft);padding:2px 8px;border-radius:99px;font-size:11px;font-weight:700;white-space:nowrap;}
.pill-no{color:var(--amber);background:var(--amber-soft);padding:2px 8px;border-radius:99px;font-size:11px;font-weight:700;white-space:nowrap;}
.switch{position:relative;width:44px;height:26px;flex-shrink:0;}
.switch input{opacity:0;width:0;height:0;}
.slider{position:absolute;inset:0;background:var(--border);border-radius:99px;transition:.2s;cursor:pointer;}
.slider:before{content:"";position:absolute;width:20px;height:20px;left:3px;top:3px;background:#fff;border-radius:50%;transition:.2s;box-shadow:0 1px 3px rgba(0,0,0,.25);}
.switch input:checked + .slider{background:var(--green);}
.switch input:checked + .slider:before{transform:translateX(18px);}
select.inp{background:var(--card2);color:var(--text);border:1px solid var(--border);border-radius:9px;padding:6px 9px;font-size:13px;}
.tabbar{position:fixed;left:0;right:0;bottom:0;background:var(--card);border-top:1px solid var(--border);display:flex;padding:6px 8px calc(6px + env(safe-area-inset-bottom));z-index:20;}
.tabbar button{flex:1;border:none;background:transparent;color:var(--sub);font-size:11px;font-weight:600;padding:4px 0;display:flex;flex-direction:column;align-items:center;gap:2px;cursor:pointer;}
.tabbar button span.ico{font-size:18px;line-height:1.1;}
.tabbar button.active{color:var(--accent);}
.page{display:none;}
.page.active{display:block;}
.toast{position:fixed;top:calc(16px + env(safe-area-inset-top));left:50%;transform:translateX(-50%);background:rgba(15,23,42,.92);color:#fff;padding:9px 16px;border-radius:99px;font-size:13px;font-weight:600;z-index:99;opacity:0;pointer-events:none;transition:opacity .2s;}
.toast.show{opacity:1;}
.empty{text-align:center;color:var(--sub);padding:24px 12px;font-size:13px;}
.log-line{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11px;padding:7px 0;border-bottom:1px solid var(--border);word-break:break-all;}
.log-line:last-child{border-bottom:none;}
.muted{color:var(--sub);font-size:12px;}
</style>
</head>
<body>
<div class="toast" id="toast"></div>
<div class="wrap">
  <div class="topbar">
    <div class="brand"><span class="brand-dot"></span>JD Price Pro</div>
    <span class="ver">v${VERSION} · 商详内嵌版</span>
  </div>

  <!-- TAB 1 -->
  <div class="page active" id="p-main">
    <div class="search-bar">
      <input id="qInput" placeholder="粘贴京东链接/SKU，或直接搜型号(如 索尼 WH-1000XM5)" />
      <button class="btn btn-pri" id="qBtn" onclick="doQuery()">查价</button>
    </div>
    <div id="detailArea"></div>
    <div class="card" id="recentCard">
      <div class="card-title"><span>最近浏览与查价</span><span class="muted" id="recentCount"></span></div>
      <div id="recentList"></div>
    </div>
  </div>

  <!-- TAB 2 -->
  <div class="page" id="p-watch">
    <div class="card">
      <div class="card-title">
        <span>降价盯盘清单</span>
        <button class="btn btn-sub btn-sm" id="checkAllBtn" onclick="checkAllWatch()">🔄 立即巡检</button>
      </div>
      <div class="muted" style="margin-bottom:10px;">每日 09:05 & 20:05 由 Loon 定时任务自动巡检实时价，击穿目标价或创新低自动推通知。</div>
      <div id="watchList"></div>
    </div>
  </div>

  <!-- TAB 3 -->
  <div class="page" id="p-cfg">
    <div class="card">
      <div class="card-title"><span>自研引擎状态（无需慢慢买 App）</span><button class="btn btn-sub btn-sm" onclick="runSelftest()">⚡ 全链路自检</button></div>
      <div id="channelBox"></div>
      <div id="selftestBox" style="margin-top:8px;"></div>
    </div>
    <div class="card">
      <div class="card-title"><span>功能开关与参数</span></div>
      <div id="cfgBox"></div>
    </div>
    <div class="card">
      <div class="card-title"><span>快捷指令 / 剪贴板一键查价</span></div>
      <div class="muted">新建 iOS 快捷指令：1. 获取剪贴板 → 2. 打开 URL：<br/><code style="word-break:break-all;color:var(--accent);">https://item.m.jd.com/_jdprice/panel?q=[剪贴板]</code><br/>支持京东口令、短链、SKU 甚至直接复制商品名！</div>
    </div>
  </div>

  <!-- TAB 4 -->
  <div class="page" id="p-diag">
    <div class="card">
      <div class="card-title">
        <span>运行诊断日志</span>
        <div style="display:flex;gap:6px;">
          <button class="btn btn-sub btn-sm" onclick="clearDiag()">清空日志</button>
          <button class="btn btn-sub btn-sm" onclick="clearCache()">清缓存</button>
        </div>
      </div>
      <div id="diagList"></div>
    </div>
  </div>
</div>

<div class="tabbar">
  <button class="active" data-tab="main" onclick="switchTab('main')"><span class="ico">📊</span><span>比价</span></button>
  <button data-tab="watch" onclick="switchTab('watch')"><span class="ico">🔔</span><span>盯盘</span></button>
  <button data-tab="cfg" onclick="switchTab('cfg')"><span class="ico">⚙️</span><span>引擎设置</span></button>
  <button data-tab="diag" onclick="switchTab('diag')"><span class="ico">🩺</span><span>诊断</span></button>
</div>

<script>
const API = "${PANEL_BASE}/api";
let STATE = { cfg: {}, status: {}, item: null, recent: [], watch: [], diag: [], range: 180 };

function esc(s){return String(s==null?"":s).replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));}
function yuan(v){const n=Number(v);if(!isFinite(n)||n<=0)return "-";return "¥"+(Number.isInteger(n)?n:n.toFixed(2).replace(/0$/,""));}
function toast(m){const el=document.getElementById("toast");el.textContent=m;el.classList.add("show");clearTimeout(toast._t);toast._t=setTimeout(()=>el.classList.remove("show"),2200);}
function fmtTime(ts){if(!ts)return "未记录";const d=new Date(ts);const p=n=>n<10?"0"+n:n;return d.getFullYear()+"-"+p(d.getMonth()+1)+"-"+p(d.getDate())+" "+p(d.getHours())+":"+p(d.getMinutes());}

function switchTab(name){
  document.querySelectorAll(".page").forEach(p=>p.classList.remove("active"));
  document.querySelectorAll(".tabbar button").forEach(b=>b.classList.remove("active"));
  document.getElementById("p-"+name).classList.add("active");
  document.querySelector('.tabbar button[data-tab="'+name+'"]').classList.add("active");
}
async function apiReq(path, opts){ const r = await fetch(API + path, opts); return await r.json(); }

function getMergedPoints(item){
  const map = {};
  const add = (arr, src) => (arr||[]).forEach(pt=>{
    if(!pt||!pt.d||!pt.p)return;
    const c = map[pt.d];
    if(!c || pt.p < c.p || (!c.note && pt.note)) map[pt.d] = {d:pt.d, p:Number(pt.p), note:pt.note||(c&&c.note)||"", url:pt.url||(c&&c.url)||"", local: src==="local" || (c&&c.local)};
  });
  add(item.external && item.external.points, "ext");
  add(item.localPoints, "local");
  return Object.keys(map).sort().map(d=>map[d]);
}

function renderChart(item){
  const all = getMergedPoints(item);
  if(!all.length) return '<div class="empty">暂无历史价格走势点<br/><span class="muted">本商品已开始本机精准追踪</span></div>';
  const days = STATE.range;
  let pts = all;
  if(days > 0){
    const cut = new Date(Date.now() - days*86400000).toISOString().slice(0,10);
    const f = all.filter(x=>x.d >= cut);
    if(f.length >= 2) pts = f;
  }
  const W = 340, H = 180, padL = 42, padR = 12, padT = 16, padB = 24;
  const prices = pts.map(x=>x.p);
  if(item.currentPrice) prices.push(item.currentPrice);
  let minP = Math.min.apply(null, prices), maxP = Math.max.apply(null, prices);
  if(maxP - minP < 1){ minP = Math.max(0, minP - 5); maxP = maxP + 5; }
  const margin = (maxP - minP) * 0.14;
  const yMin = Math.max(0, minP - margin), yMax = maxP + margin;
  const xAt = i => pts.length === 1 ? (padL + (W-padL-padR)/2) : (padL + (i/(pts.length-1))*(W-padL-padR));
  const yAt = p => padT + (1 - (p - yMin)/(yMax - yMin))*(H-padT-padB);

  let minIdx = 0;
  for(let i=1;i<pts.length;i++) if(pts[i].p < pts[minIdx].p) minIdx = i;

  const linePts = pts.map((pt,i)=>xAt(i).toFixed(1)+","+yAt(pt.p).toFixed(1)).join(" ");
  const areaPath = pts.length > 1
    ? "M"+xAt(0).toFixed(1)+","+(H-padB)+" L"+pts.map((pt,i)=>xAt(i).toFixed(1)+","+yAt(pt.p).toFixed(1)).join(" L")+" L"+xAt(pts.length-1).toFixed(1)+","+(H-padB)+" Z" : "";

  const curY = item.currentPrice ? yAt(item.currentPrice).toFixed(1) : null;
  let gridSvg = "";
  [yMax, (yMax+yMin)/2, yMin].forEach(val=>{
    const y = yAt(val).toFixed(1);
    gridSvg += '<line x1="'+padL+'" y1="'+y+'" x2="'+(W-padR)+'" y2="'+y+'" stroke="var(--border)" stroke-dasharray="3,3" stroke-width="1"/>';
    gridSvg += '<text x="'+(padL-4)+'" y="'+(Number(y)+3)+'" text-anchor="end" font-size="9" fill="var(--sub)">'+Math.round(val)+'</text>';
  });
  let localDots = "";
  pts.forEach((pt, i)=>{
    if(pt.local) localDots += '<circle cx="'+xAt(i).toFixed(1)+'" cy="'+yAt(pt.p).toFixed(1)+'" r="3.2" fill="#fff" stroke="var(--blue)" stroke-width="1.8"/>';
  });

  const minX = xAt(minIdx).toFixed(1), minY = yAt(pts[minIdx].p).toFixed(1);
  window._chartCtx = { pts, W, H, padL, padR, padT, padB, xAt, yAt };

  return '<div class="chart-box">' +
    '<div class="chart-tip" id="chartTip"><span>滑动查看每日实付价与攻略</span><strong>最低 '+yuan(pts[minIdx].p)+' ('+pts[minIdx].d+')</strong></div>' +
    '<svg id="priceSvg" viewBox="0 0 '+W+' '+H+'" style="width:100%;height:auto;display:block;overflow:visible;">' +
    '<defs><linearGradient id="gArea" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="#16a34a" stop-opacity=".28"/><stop offset="100%" stop-color="#16a34a" stop-opacity="0"/></linearGradient></defs>' +
    gridSvg +
    (areaPath ? '<path d="'+areaPath+'" fill="url(#gArea)"/>' : '') +
    (pts.length > 1 ? '<polyline fill="none" stroke="var(--green)" stroke-width="2.2" stroke-linejoin="round" stroke-linecap="round" points="'+linePts+'"/>' : '') +
    (curY ? '<line x1="'+padL+'" y1="'+curY+'" x2="'+(W-padR)+'" y2="'+curY+'" stroke="var(--accent)" stroke-dasharray="4,3" stroke-width="1.2"/>' : '') +
    localDots +
    '<circle cx="'+minX+'" cy="'+minY+'" r="4.5" fill="var(--accent)" stroke="#fff" stroke-width="1.5"/>' +
    '<line id="crossLine" x1="0" y1="'+padT+'" x2="0" y2="'+(H-padB)+'" stroke="var(--blue)" stroke-width="1.2" style="display:none"/>' +
    '<circle id="crossDot" cx="0" cy="0" r="4.8" fill="var(--blue)" stroke="#fff" stroke-width="1.5" style="display:none"/>' +
    '<text x="'+padL+'" y="'+(H-6)+'" font-size="9" fill="var(--sub)">'+pts[0].d.slice(2)+'</text>' +
    '<text x="'+(W-padR)+'" y="'+(H-6)+'" text-anchor="end" font-size="9" fill="var(--sub)">'+pts[pts.length-1].d.slice(2)+'</text>' +
    '</svg></div>';
}

function bindChartTouch(){
  const svg = document.getElementById("priceSvg");
  if(!svg || !window._chartCtx) return;
  const ctx = window._chartCtx;
  const update = clientX => {
    const rect = svg.getBoundingClientRect();
    const rx = ((clientX - rect.left) / rect.width) * ctx.W;
    const ratio = Math.max(0, Math.min(1, (rx - ctx.padL) / (ctx.W - ctx.padL - ctx.padR)));
    const idx = Math.round(ratio * (ctx.pts.length - 1));
    const pt = ctx.pts[idx];
    if(!pt) return;
    const cx = ctx.xAt(idx), cy = ctx.yAt(pt.p);
    const ln = document.getElementById("crossLine"), dt = document.getElementById("crossDot"), tip = document.getElementById("chartTip");
    ln.setAttribute("x1", cx); ln.setAttribute("x2", cx); ln.style.display = "";
    dt.setAttribute("cx", cx); dt.setAttribute("cy", cy); dt.style.display = "";
    const linkHtml = pt.url ? ' <a href="'+esc(pt.url)+'" target="_blank">攻略→</a>' : '';
    tip.innerHTML = '<span>'+pt.d+(pt.note?' · '+esc(pt.note.slice(0,14)):'')+linkHtml+'</span><strong>'+yuan(pt.p)+'</strong>';
  };
  svg.addEventListener("pointerdown", e=>update(e.clientX));
  svg.addEventListener("pointermove", e=>{ if(e.buttons || e.pointerType==="touch") update(e.clientX); });
  svg.addEventListener("touchmove", e=>{ if(e.touches[0]) update(e.touches[0].clientX); }, {passive:true});
}

function renderDetail(){
  const el = document.getElementById("detailArea");
  const item = STATE.item;
  if(!item){ el.innerHTML = ""; return; }
  const a = item.analysis || {}, st = a.stats || {};
  const watched = !item.isKeyword && (STATE.watch||[]).find(w=>w.sku===item.sku);
  const mc = (item.smzdm && item.smzdm.mallCompare) || [];
  const deals = (item.smzdm && item.smzdm.deals) || [];

  const mallHtml = mc.length
    ? '<div class="mall-grid">' + mc.map((m, i)=>
        '<a class="mall-card '+(i===0?'best':'')+'" href="'+esc(m.url)+'" target="_blank">' +
          '<div class="mall-name"><span>'+esc(m.mall)+'</span>'+(i===0?'<span style="font-size:10px;color:var(--green);">全网最低</span>':'<span class="muted" style="font-size:10px;">'+esc(m.date)+'</span>')+'</div>' +
          '<div class="mall-price">'+yuan(m.price)+'</div>' +
          '<div class="mall-sub">'+esc(m.priceText)+' · '+esc(m.date)+'</div>' +
        '</a>'
      ).join("") + '</div>'
    : '<div class="muted">近 90 天暂无跨平台同款比价记录</div>';

  const dealsHtml = deals.length
    ? deals.map(d=>'<a class="deal" href="'+esc(d.url)+'" target="_blank"><div class="deal-top"><span class="deal-p">'+esc(d.priceText)+'</span><span class="deal-meta">'+esc(d.mall)+' · '+esc(d.date)+' · 值 '+d.worthy+'</span></div><div class="deal-t">'+esc(d.title)+'</div></a>').join("")
    : '<div class="muted">暂未命中近期同款爆料</div>';

  const jdAppUrl = item.isKeyword ? 'https://so.m.jd.com/ware/search.action?keyword='+encodeURIComponent(item.title) : 'openapp.jdmobile://virtual?params='+encodeURIComponent(JSON.stringify({category:"jump",des:"productDetail",skuId:String(item.sku),sourceType:"JSHOP_SOURCE_TYPE"}));
  const smzdmUrl = 'https://search.smzdm.com/?c=home&s='+encodeURIComponent((item.smzdm&&item.smzdm.query)||item.title.slice(0,20));
  const mmbUrl = item.isKeyword ? 'https://tool.manmanbuy.com/HistoryLowest.aspx' : 'https://tool.manmanbuy.com/historyLowest.aspx?url='+encodeURIComponent('https://item.jd.com/'+item.sku+'.html');
  const gwUrl = item.isKeyword ? 'https://www.gwdang.com/' : 'https://www.gwdang.com/trend/'+item.sku+'-3.html';

  el.innerHTML =
    '<div class="card">' +
      '<div class="prod-head">' +
        (item.image ? '<img class="prod-img" src="'+esc(item.image)+'" />' : '<div class="prod-img"></div>') +
        '<div style="flex:1;min-width:0;">' +
          '<div class="prod-title">'+esc(item.title)+'</div>' +
          '<div class="price-row"><span class="cur-price">'+yuan(item.currentPrice)+'</span><span class="badge b-'+(a.grade||"unknown")+'">'+esc(a.badge||"比价")+'</span></div>' +
          '<div class="muted" style="margin-top:3px;">'+(item.isKeyword?'全网型号模式':'SKU '+esc(item.sku))+' · '+esc(item.priceSource||"实时")+' · '+fmtTime(item.updatedAt)+'</div>' +
        '</div>' +
      '</div>' +
      '<div class="verdict v-'+(a.grade||"unknown")+'">'+esc(a.verdict||"")+'</div>' +
      '<div class="actions">' +
        (!item.isKeyword ? '<button class="btn btn-pri" onclick="addWatchPrompt()">'+(watched?'🔔 目标 '+yuan(watched.targetPrice||'降价'):'➕ 加入降价盯盘')+'</button>' : '') +
        '<button class="btn btn-sub" onclick="refreshCurrent()">🔄 强制刷新</button>' +
      '</div>' +
    '</div>' +

    '<div class="card">' +
      '<div class="card-title"><span>📈 京东实付历史走势</span><div class="range-tabs">' +
        [30,90,180,0].map(r=>'<button class="rtab '+(STATE.range===r?'active':'')+'" onclick="setRange('+r+')">'+(r?r+'天':'全部')+'</button>').join('') +
      '</div></div>' +
      renderChart(item) +
    '</div>' +

    '<div class="card">' +
      '<div class="card-title"><span>🌐 全网跨平台同款比价（近90天）</span><span class="muted">点击看凑单攻略</span></div>' +
      mallHtml +
    '</div>' +

    '<div class="card">' +
      '<div class="card-title"><span>🏷️ 关键价格锚点</span><span class="muted">'+(a.percentile!=null?'历史前 '+a.percentile+'%':'共 '+(a.pointCount||0)+' 天')+'</span></div>' +
      '<div class="grid">' +
        statBox("实付史低", st.allMin && st.allMin.p, st.allMin && st.allMin.d) +
        statBox("30天最低", st.d30Min && st.d30Min.p, st.d30Min && st.d30Min.d) +
        statBox("90天最低", st.d90Min && st.d90Min.p, st.d90Min && st.d90Min.d) +
        statBox("180天最低", st.d180Min && st.d180Min.p, st.d180Min && st.d180Min.d) +
        statBox("618大促", st.p618 && st.p618.p, st.p618 && st.p618.d) +
        statBox("双11大促", st.p1111 && st.p1111.p, st.p1111 && st.p1111.d) +
      '</div>' +
    '</div>' +

    '<div class="card">' +
      '<div class="card-title"><span>🔥 精选神价与凑单攻略</span><span class="muted">已去噪对齐型号</span></div>' +
      dealsHtml +
    '</div>' +

    '<div class="card">' +
      '<div class="card-title"><span>快捷直达</span></div>' +
      '<div class="links-row">' +
        '<a href="'+jdAppUrl+'">📱 '+(item.isKeyword?'京东搜同款':'回京东 App')+'</a>' +
        '<a href="'+smzdmUrl+'" target="_blank">🔥 值得买全网查</a>' +
        '<a href="'+mmbUrl+'" target="_blank">📈 慢慢买网页兜底</a>' +
        '<a href="'+gwUrl+'" target="_blank">🛒 购物党网页兜底</a>' +
      '</div>' +
    '</div>';
  bindChartTouch();
}

function statBox(label, price, date){
  return '<div class="stat"><div class="k">'+label+'</div><div class="v">'+yuan(price)+'</div><div class="d">'+(date?esc(date.slice(2)):'-')+'</div></div>';
}
function setRange(r){ STATE.range = r; renderDetail(); }

function renderRecent(){
  const list = STATE.recent || [];
  document.getElementById("recentCount").textContent = list.length ? list.length + " 件" : "";
  const el = document.getElementById("recentList");
  if(!list.length){ el.innerHTML = '<div class="empty">逛一逛京东商品页，或在上方输入京东链接 / 型号关键词立即体验</div>'; return; }
  el.innerHTML = list.map(r=>
    '<div class="list-item" onclick="loadSku(\\''+esc(r.sku)+'\\')">' +
      (r.image ? '<img src="'+esc(r.image)+'" />' : '<img />') +
      '<div class="info"><div class="t">'+esc(r.title)+'</div><div class="m"><strong style="color:var(--accent)">'+yuan(r.price)+'</strong>'+(r.allMin?'<span>史低 '+yuan(r.allMin)+'</span>':'')+'<span>'+esc(r.badge||'')+'</span></div></div>' +
    '</div>'
  ).join("");
}

function renderWatch(){
  const list = STATE.watch || [];
  const el = document.getElementById("watchList");
  if(!list.length){ el.innerHTML = '<div class="empty">暂无盯盘商品<br/><span class="muted">在商品比价详情中点「加入降价盯盘」即可</span></div>'; return; }
  el.innerHTML = list.map(w=>
    '<div class="list-item" style="cursor:default;">' +
      (w.image ? '<img src="'+esc(w.image)+'" onclick="loadSku(\\''+esc(w.sku)+'\\');switchTab(\\'main\\')"/>' : '<img/>') +
      '<div class="info" onclick="loadSku(\\''+esc(w.sku)+'\\');switchTab(\\'main\\')" style="cursor:pointer;">' +
        '<div class="t">'+esc(w.title)+'</div>' +
        '<div class="m"><strong style="color:var(--accent)">现 '+yuan(w.lastPrice)+'</strong><span>目标 '+yuan(w.targetPrice||'降价')+'</span><span>低 '+yuan(w.minPrice)+'</span></div>' +
        '<div class="muted" style="font-size:11px;">巡检 '+fmtTime(w.checkedAt)+'</div>' +
      '</div>' +
      '<button class="btn btn-sub btn-sm" onclick="removeWatch(\\''+esc(w.sku)+'\\')">删</button>' +
    '</div>'
  ).join("");
}

function renderSettings(){
  const s = STATE.status || {}, c = STATE.cfg || {};
  document.getElementById("channelBox").innerHTML =
    '<div class="row"><div><strong>L1 · 京东 365天实付历史主引擎</strong><div class="desc">完全脱离慢慢买 App，免登录拉取京东国补/大促/神券实付走势</div></div><span class="pill-ok">免登主引擎</span></div>' +
    '<div class="row"><div><strong>L2 · 全网跨平台同款比价</strong><div class="desc">同步对比京东、拼多多、天猫、抖音近90天最低实付价</div></div><span class="pill-ok">开箱即用</span></div>' +
    '<div class="row"><div><strong>L3 · 本机私有精准 SKU 历史库</strong><div class="desc">已沉淀 '+(s.localCount||0)+' 件商品 · 盯盘 '+(s.watchCount||0)+' 件</div></div><span class="pill-ok">本地永存</span></div>' +
    '<div class="row"><div><strong>L4 · 慢慢买 Web 标价补充（可选）</strong><div class="desc">'+(s.mmbWeb&&s.mmbWeb.ready?'已捕获于 '+fmtTime(s.mmbWeb.capturedAt):'不配置也不影响使用；如需额外叠加标价曲线点右侧捕获')+'</div></div><div style="display:flex;gap:6px;align-items:center;"><span class="'+(s.mmbWeb&&s.mmbWeb.ready?'pill-ok':'pill-no')+'">'+(s.mmbWeb&&s.mmbWeb.ready?'已就绪':'可选')+'</span>'+(s.mmbWeb&&s.mmbWeb.ready?'<button class="btn btn-sub btn-sm" onclick="clearCred(\\'clear_mmb_web\\')">清</button>':'<a class="btn btn-sub btn-sm" style="text-decoration:none;" href="https://tool.manmanbuy.com/HistoryLowest.aspx" target="_blank">去捕获</a>')+'</div></div>';

  document.getElementById("cfgBox").innerHTML =
    toggleRow("inject", "京东 App & H5 商详页原生内嵌", "直接显示在商品价格标题下方，点击超链即开走势图（默认开启）", c.inject) +
    toggleRow("notify", "额外推送系统通知", "默认关闭（纯商详内嵌零打扰），需要横幅提醒时可开启", c.notify) +
    toggleRow("useMmbWeb", "叠加慢慢买 Web 标价曲线（可选）", "仅在已捕获 Web 凭据时生效，默认纯零慢买内核", c.useMmbWeb) +
    '<div class="row"><div><strong>同商品防抖冷却</strong><div class="desc">避免商详与图文连环弹两次通知</div></div><select class="inp" onchange="saveCfg({debounceSec:Number(this.value)})">' +
      [0,30,45,90,180].map(v=>'<option value="'+v+'" '+(Number(c.debounceSec)===v?'selected':'')+'>'+(v?v+' 秒':'关闭')+'</option>').join('') +
    '</select></div>' +
    '<div class="row"><div><strong>盯盘自动降幅提醒</strong><div class="desc">未设目标价时，单次降幅超过该比例即推送</div></div><select class="inp" onchange="saveCfg({watchDropPct:Number(this.value)})">' +
      [1,3,5,10].map(v=>'<option value="'+v+'" '+(Number(c.watchDropPct)===v?'selected':'')+'>≥ '+v+'%</option>').join('') +
    '</select></div>';
}

function toggleRow(key, title, desc, checked){
  return '<div class="row"><div><strong>'+title+'</strong><div class="desc">'+desc+'</div></div><label class="switch"><input type="checkbox" '+(checked?'checked':'')+' onchange="saveCfg({'+key+':this.checked})"/><span class="slider"></span></label></div>';
}

function renderDiag(){
  const list = STATE.diag || [];
  const el = document.getElementById("diagList");
  if(!list.length){ el.innerHTML = '<div class="empty">暂无运行日志</div>'; return; }
  el.innerHTML = list.map(l=>'<div class="log-line"><span style="color:var(--accent);font-weight:700;">['+esc(l.tag)+']</span> <span class="muted">'+esc(l.t)+'</span><br/>'+esc(l.msg)+(l.detail?' · <span class="muted">'+esc(l.detail)+'</span>':'')+'</div>').join("");
}

async function doQuery(inputOverride, force){
  const q = (inputOverride != null ? inputOverride : document.getElementById("qInput").value).trim();
  if(!q){ toast("请输入京东链接、SKU 或商品型号"); return; }
  const btn = document.getElementById("qBtn");
  btn.disabled = true; btn.textContent = "查询中…";
  try{
    const res = await apiReq("/query?q="+encodeURIComponent(q)+(force?"&force=1":""));
    if(!res.ok){ toast(res.msg || "查询失败"); return; }
    STATE.item = res.item; STATE.recent = res.recent || STATE.recent; STATE.status = res.status || STATE.status;
    renderDetail(); renderRecent(); renderSettings();
    toast("已更新：" + (res.item.analysis && res.item.analysis.pointCount ? res.item.analysis.pointCount + "天历史" : yuan(res.item.currentPrice)));
  }catch(e){ toast("请求失败：" + e.message); }
  finally{ btn.disabled = false; btn.textContent = "查价"; }
}
function loadSku(sku){ document.getElementById("qInput").value = sku; doQuery(sku, false); window.scrollTo({top:0,behavior:"smooth"}); }
function refreshCurrent(){ if(STATE.item) doQuery(STATE.item.isKeyword ? STATE.item.title : STATE.item.sku, true); }

async function addWatchPrompt(){
  if(!STATE.item || STATE.item.isKeyword) return;
  const cur = STATE.item.currentPrice || "";
  const suggested = STATE.item.analysis && STATE.item.analysis.stats && STATE.item.analysis.stats.allMin ? STATE.item.analysis.stats.allMin.p : (cur ? Math.floor(cur * 0.92) : "");
  const val = prompt("设置心理目标价（元，留空则任意大幅降价提醒）：", suggested);
  if(val === null) return;
  const res = await apiReq("/watch", { method:"POST", headers:{"Content-Type":"application/json"}, body: JSON.stringify({ sku: STATE.item.sku, title: STATE.item.title, image: STATE.item.image, currentPrice: STATE.item.currentPrice, targetPrice: val }) });
  if(res.ok){ STATE.watch = res.watch; renderDetail(); renderWatch(); renderSettings(); toast("已加入降价盯盘"); }
}
async function removeWatch(sku){
  const res = await apiReq("/watch", { method:"POST", headers:{"Content-Type":"application/json"}, body: JSON.stringify({ action:"remove", sku }) });
  if(res.ok){ STATE.watch = res.watch; renderDetail(); renderWatch(); renderSettings(); toast("已移出盯盘"); }
}
async function checkAllWatch(){
  const btn = document.getElementById("checkAllBtn"); btn.disabled = true; btn.textContent = "巡检中…";
  try{
    const res = await apiReq("/watch", { method:"POST", headers:{"Content-Type":"application/json"}, body: JSON.stringify({ action:"check_all" }) });
    if(res.ok){ STATE.watch = res.watch; renderWatch(); toast("全部盯盘已更新最新价"); }
  }finally{ btn.disabled = false; btn.textContent = "🔄 立即巡检"; }
}
async function saveCfg(patch){
  const res = await apiReq("/config", { method:"POST", headers:{"Content-Type":"application/json"}, body: JSON.stringify({ cfg: patch }) });
  if(res.ok){ STATE.cfg = res.cfg; toast("设置已保存"); }
}
async function clearCred(action){
  const res = await apiReq("/config", { method:"POST", headers:{"Content-Type":"application/json"}, body: JSON.stringify({ action }) });
  if(res.ok){ STATE.status = res.status; renderSettings(); toast("已清除凭据"); }
}
async function clearCache(){
  const res = await apiReq("/config", { method:"POST", headers:{"Content-Type":"application/json"}, body: JSON.stringify({ action:"clear_cache" }) });
  if(res.ok){ STATE.status = res.status; STATE.recent = []; renderRecent(); renderSettings(); toast("已清理非盯盘缓存"); }
}
async function clearDiag(){
  const res = await apiReq("/config", { method:"POST", headers:{"Content-Type":"application/json"}, body: JSON.stringify({ action:"clear_diag" }) });
  if(res.ok){ STATE.diag = []; renderDiag(); toast("日志已清空"); }
}
async function runSelftest(){
  const box = document.getElementById("selftestBox");
  box.innerHTML = '<div class="muted">正在实测自研双轨引擎连通性…</div>';
  const res = await apiReq("/selftest");
  if(!res.ok){ box.innerHTML = '<div class="muted">自检异常</div>'; return; }
  const r = res.result;
  const line = (name, o) => '<div style="font-size:12px;margin-top:4px;">'+(o.ok?'✅ ':'⚠️ ')+'<strong>'+name+'</strong> ('+o.ms+'ms)：'+esc(o.detail)+'</div>';
  box.innerHTML = '<div style="padding:10px;border-radius:11px;background:var(--card2);border:1px solid var(--border);">' +
    line("京东实付历史曲线", r.smzdmHistory) + line("全网跨平台比价", r.crossMall) + line("京东H5直查", r.jdH5) + '</div>';
}

(async function init(){
  const sp = new URLSearchParams(location.search);
  const sku = sp.get("sku"), q = sp.get("q");
  if(location.hash === "#watch") switchTab("watch");
  const data = await apiReq("/bootstrap" + (sku ? "?sku="+encodeURIComponent(sku) : ""));
  if(data.ok){
    STATE.cfg = data.cfg; STATE.status = data.status; STATE.item = data.item;
    STATE.recent = data.recent || []; STATE.watch = data.watch || []; STATE.diag = data.diag || [];
    renderDetail(); renderRecent(); renderWatch(); renderSettings(); renderDiag();
  }
  if(q){ document.getElementById("qInput").value = q; doQuery(q, false); }
  else if(sku && !STATE.item){ document.getElementById("qInput").value = sku; doQuery(sku, false); }
})();
</script>
</body>
</html>`;
}

async function main() {
  const url = ($request && $request.url) || "";
  const method = (($request && $request.method) || "GET").toUpperCase();
  const m = url.match(/\/_jdprice(\/[^?#]*)/i);
  const subPath = (m && m[1]) || "/panel";

  if (subPath === "/" || subPath === "/panel") return $done(htmlResp(renderPanelHtml()));
  if (subPath.startsWith("/api/")) return $done(await handleApi(subPath, url, method, ($request && $request.body) || ""));
  return $done(htmlResp(renderPanelHtml()));
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = { VERSION, renderPanelHtml, handleApi, resolveInput, queryBySkuOrKeyword, main };
} else {
  main().catch((e) => { $done(jsonResp(500, { ok: false, msg: e && e.message ? e.message : String(e) })); });
}
