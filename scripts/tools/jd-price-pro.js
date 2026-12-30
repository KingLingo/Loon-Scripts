/**
 * JD Price Pro v2.0 — 零慢慢买依赖 · 自研全网实付历史价 + 跨平台比价 + 降价盯盘引擎
 *
 * 为什么彻底超越传统慢慢买系插件：
 * 1. 彻底摆脱慢慢买 App（已频繁 7700 强登录/滑块失效），开箱零配置 1 秒满血运行！
 * 2. L1 主引擎（免登录永生双轨内核）：
 *    - 轨道 A：SMZDM 纯京东精选历史流（mall_id=183, type=youhui, limit=100 + 自动远期补页），
 *      直接生成 180~365 天京东真实实付历史走势曲线（含 618 / 双11 / 京东国补 / 神券到手价）。
 *    - 轨道 B：SMZDM 全网实时同款比价（京东 vs 拼多多 vs 天猫/天猫超市 vs 抖音商城）。
 *    - 核心自研「Semantic SKU Matcher + 中位数离群清洗」：精准屏蔽 Pro/Max 混串、二手/美版/租机、
 *      配件保护壳、整箱多件与同品牌低价子型号（如茅台1935、戴森V9），高信噪比还原真实曲线。
 * 3. L2 京东原生商详深度提取 + 协议降级（阻断 HTTPDNS 与 QUIC/UDP 443，5 路商详入口全覆盖）。
 * 4. L3 本机私有精准 SKU 日级历史库（自动与实付曲线双轨叠加）。
 * 5. L4 慢慢买 Web 降级为纯可选扩展（无需安装慢慢买 App，不配置也 100% 完整出图）。
 * 6. 内置 Cron 定时降价盯盘巡检（每日 09:05 & 20:05 免登录直查京东实时价）。
 */

"use strict";

const VERSION = "2.2.0";
const PANEL_BASE = "https://item.m.jd.com/_jdprice";

const KEYS = {
  CFG: "jdpp:cfg",
  MMB_WEB: "jdpp:mmb_web",
  SKU_CTX: "jdpp:sku_ctx",
  META_CACHE: "jdpp:meta_cache",
  PRICE_CACHE: "jdpp:price_cache",
  DEBOUNCE: "jdpp:debounce",
  HIST_IDX: "jdpp:hist_idx",
  ITEM_PREFIX: "jdpp:item:",
  WATCH: "jdpp:watch",
  RECENT: "jdpp:recent",
  DIAG: "jdpp:diag",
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

// ======================== 运行时适配器（Loon / QX / Node 测试通用） ========================

function createRuntime() {
  const hasLoon = typeof $persistentStore !== "undefined" && typeof $httpClient !== "undefined";
  const hasQX = typeof $prefs !== "undefined" && typeof $task !== "undefined";

  function read(key) {
    try {
      if (hasLoon) return $persistentStore.read(key);
      if (hasQX) return $prefs.valueForKey(key);
    } catch (_) {}
    return null;
  }

  function write(val, key) {
    try {
      const s = typeof val === "string" ? val : JSON.stringify(val);
      if (hasLoon) return $persistentStore.write(s, key);
      if (hasQX) return $prefs.setValueForKey(s, key);
    } catch (_) {}
    return false;
  }

  function readJSON(key, fallback) {
    const raw = read(key);
    if (!raw) return fallback;
    try {
      return JSON.parse(raw);
    } catch (_) {
      return fallback;
    }
  }

  function notify(title, subtitle, body, attach) {
    try {
      if (typeof $notification !== "undefined" && $notification.post) {
        if (attach && typeof attach === "object") $notification.post(title || "", subtitle || "", body || "", attach);
        else $notification.post(title || "", subtitle || "", body || "");
        return;
      }
      if (typeof $notify === "function") {
        const qxOpts = {};
        if (attach && attach.openUrl) qxOpts["open-url"] = attach.openUrl;
        if (attach && attach.mediaUrl) qxOpts["media-url"] = attach.mediaUrl;
        $notify(title || "", subtitle || "", body || "", qxOpts);
      }
    } catch (e) {
      console.log("[JDPricePro] notify err: " + e);
    }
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
          resolve({
            status: (resp && (resp.status || resp.statusCode)) || 0,
            headers: (resp && resp.headers) || {},
            body: body == null ? "" : String(body),
          });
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
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error("HTTP timeout " + ms + "ms")), ms);
    });
    return Promise.race([p, timeout]).finally(() => {
      if (timer) clearTimeout(timer);
    });
  }

  return { read, write, readJSON, notify, httpFetch };
}

const $ = createRuntime();

// ======================== 基础工具与 MD5 ========================

function pad2(n) { return n < 10 ? "0" + n : String(n); }
function formatDate(ts) {
  const d = new Date(ts);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}
function formatDateTime(ts) {
  const d = new Date(ts);
  return `${formatDate(ts)} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}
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

function fmtYuan(n) {
  const p = toPrice(n);
  if (p === null) return "-";
  return "¥" + (Number.isInteger(p) ? String(p) : p.toFixed(2).replace(/0$/, ""));
}

function diffText(cur, ref) {
  const c = toPrice(cur), r = toPrice(ref);
  if (c === null || r === null) return "";
  const d = Math.round((c - r) * 100) / 100;
  if (Math.abs(d) < 0.01) return "持平";
  const pct = Math.round((Math.abs(d) / r) * 100);
  return d > 0 ? `高¥${d}(+${pct}%)` : `低¥${Math.abs(d)}(-${pct}%)`;
}

function safeDecode(s) {
  try { return decodeURIComponent(String(s).replace(/\+/g, " ")); } catch (_) { return String(s || ""); }
}

function encodeRFC3986(str) {
  return encodeURIComponent(String(str)).replace(/[!'()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());
}

function headerGet(headers, name) {
  if (!headers || typeof headers !== "object") return "";
  const target = name.toLowerCase();
  for (const k of Object.keys(headers)) {
    if (k.toLowerCase() === target) {
      const v = headers[k];
      return Array.isArray(v) ? v.join("; ") : String(v || "");
    }
  }
  return "";
}

function parseForm(raw) {
  const out = {};
  if (!raw || typeof raw !== "string") return out;
  raw.split("&").forEach((pair) => {
    const idx = pair.indexOf("=");
    if (idx > 0) out[safeDecode(pair.slice(0, idx))] = safeDecode(pair.slice(idx + 1));
  });
  return out;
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
  const cfg = getCfg();
  if (cfg.debug || tag === "ERR" || tag === "CRON" || tag === "AUTH") {
    console.log(`[JDPricePro][${tag}] ${msg}` + (detail ? ` | ${detail}` : ""));
  }
  try {
    const list = $.readJSON(KEYS.DIAG, []);
    list.unshift({
      at: Date.now(),
      t: formatDateTime(Date.now()),
      tag,
      msg: String(msg || "").slice(0, 140),
      detail: detail ? String(detail).slice(0, 180) : "",
    });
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

// ======================== 模块 1：京东协议降级与商详深度解析 ========================

function stripJdNetworkOptimizations(url, bodyStr) {
  if (!bodyStr) return null;
  let obj;
  try { obj = JSON.parse(bodyStr); } catch (_) { return null; }
  let changed = false;

  if (url.includes("serverConfig") && obj && obj.serverConfig && typeof obj.serverConfig === "object") {
    const sc = obj.serverConfig;
    ["httpdns", "dnsvip", "dnsvip_v6", "quic", "quicConfig", "http3", "h3Config", "cronet"].forEach((k) => {
      if (k in sc) { delete sc[k]; changed = true; }
    });
    ["quicEnable", "enableQuic", "http3Enable", "h3Enable", "httpdnsEnable"].forEach((k) => {
      if (k in sc) { sc[k] = typeof sc[k] === "boolean" ? false : "0"; changed = true; }
    });
  }

  if (url.includes("basicConfig") && obj && obj.data && typeof obj.data === "object") {
    const d = obj.data;
    if (d.JDHttpToolKit && typeof d.JDHttpToolKit === "object") {
      ["httpdns", "dnsvipV6", "dnsvip", "quic", "quicConfig", "h3", "http3"].forEach((k) => {
        if (k in d.JDHttpToolKit) { delete d.JDHttpToolKit[k]; changed = true; }
      });
    }
    if (d.jCommandConfig && typeof d.jCommandConfig === "object" && "httpdnsConfig" in d.jCommandConfig) {
      delete d.jCommandConfig.httpdnsConfig;
      changed = true;
    }
    if (d.JDQuicConfig) { delete d.JDQuicConfig; changed = true; }
  }
  return changed ? JSON.stringify(obj) : null;
}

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

function captureJdRequestMeta(url, reqBody) {
  const fnMatch = url.match(/[?&]functionId=([^&]+)/i);
  const fn = fnMatch ? safeDecode(fnMatch[1]) : "";
  if (!/(?:wareBusiness|lite_wareBusiness|pingou_item|pc_detailpage_wareBusiness|skuDetail)/i.test(fn)) return;

  let sku = extractSkuFromText(url);
  if (!sku && reqBody) {
    const form = parseForm(reqBody);
    sku = (form.body && extractSkuFromText(form.body)) || extractSkuFromText(reqBody);
  }
  if (!sku) return;

  const ctx = $.readJSON(KEYS.SKU_CTX, {});
  const now = Date.now();
  for (const k of Object.keys(ctx)) if (!ctx[k] || now - ctx[k].at > 90000) delete ctx[k];
  ctx.last = { sku, fn, at: now };
  $.write(ctx, KEYS.SKU_CTX);
}

function getRecentRequestSku(fn) {
  const ctx = $.readJSON(KEYS.SKU_CTX, {});
  if (ctx.last && Date.now() - ctx.last.at < 20000 && (!fn || ctx.last.fn === fn)) return ctx.last.sku;
  return null;
}

function cacheBatchPrices(bodyStr) {
  if (!bodyStr) return;
  try {
    const obj = JSON.parse(bodyStr);
    const list = Array.isArray(obj) ? obj : Array.isArray(obj.data) ? obj.data : Array.isArray(obj.result) ? obj.result : [];
    if (!list.length) return;
    const cache = $.readJSON(KEYS.PRICE_CACHE, {});
    const now = Date.now();
    for (const k of Object.keys(cache)) if (!cache[k] || now - cache[k].at > 180000) delete cache[k];
    let count = 0;
    for (const row of list) {
      if (!row || typeof row !== "object") continue;
      const rawId = String(row.id || row.skuId || row.sku || "").replace(/^J_/i, "");
      if (!/^\d{6,16}$/.test(rawId)) continue;
      const p = toPrice(row.p || row.jprice || row.jdPrice || row.price);
      if (p) { cache[rawId] = { p, at: now }; count++; }
    }
    if (count > 0) $.write(cache, KEYS.PRICE_CACHE);
  } catch (_) {}
}

function getCachedBatchPrice(sku) {
  const cache = $.readJSON(KEYS.PRICE_CACHE, {});
  const hit = cache[sku];
  return hit && Date.now() - hit.at < 180000 ? hit.p : null;
}

function saveMetaCache(product) {
  if (!product || !product.sku) return;
  const cache = $.readJSON(KEYS.META_CACHE, {});
  const now = Date.now();
  for (const k of Object.keys(cache)) if (!cache[k] || now - cache[k].at > 600000) delete cache[k];
  const prev = cache[product.sku] || {};
  cache[product.sku] = {
    sku: product.sku,
    title: product.title || prev.title || "",
    price: toPrice(product.price) || prev.price || null,
    listPrice: toPrice(product.listPrice) || prev.listPrice || null,
    plusPrice: toPrice(product.plusPrice) || prev.plusPrice || null,
    image: product.image || prev.image || "",
    source: product.source || prev.source || "京东商详",
    at: now,
  };
  $.write(cache, KEYS.META_CACHE);
}

function getMetaCache(sku) {
  const cache = $.readJSON(KEYS.META_CACHE, {});
  const hit = cache[String(sku)];
  return hit && Date.now() - hit.at < 600000 ? hit : null;
}

function parseJdAppDetail(bodyStr, fallbackSku) {
  let obj;
  try { obj = JSON.parse(bodyStr); } catch (_) {
    return fallbackSku ? { sku: fallbackSku, title: "", price: null, image: "", source: "请求回退", jdTags: [], rawObj: null } : null;
  }
  if (!obj || typeof obj !== "object") return null;

  const root =
    Array.isArray(obj.floors) || obj.others || obj.commonBaseInfo || obj.domain
      ? obj
      : obj.data && (Array.isArray(obj.data.floors) || obj.data.others || obj.data.commonBaseInfo)
      ? obj.data
      : obj;

  const containers = [];
  if (Array.isArray(root.floors)) {
    for (let i = 0; i < Math.min(root.floors.length, 130); i++) {
      if (root.floors[i] && root.floors[i].data) containers.push(root.floors[i].data);
    }
  }
  if (root.others) containers.push(root.others);
  if (root.commonBaseInfo) containers.push(root.commonBaseInfo.data || root.commonBaseInfo);
  if (root.domain) containers.push(root.domain);
  containers.push(root);

  let sku = null, title = "", price = null, handPrice = null, plusPrice = null, image = "";
  const jdTags = [];

  for (const d of containers) {
    if (!d || typeof d !== "object") continue;
    if (!sku) {
      const share = (d.property && d.property.shareUrl) || d.h5Url || "";
      sku =
        (d.wareInfo && /^\d{6,16}$/.test(String(d.wareInfo.skuId || "")) ? String(d.wareInfo.skuId) : null) ||
        extractSkuFromText(share) ||
        (/^\d{6,16}$/.test(String(d.skuId || "")) ? String(d.skuId) : null);
    }
    if (!title && d.wareInfo) {
      const t = d.wareInfo.wname || d.wareInfo.wareName || d.wareInfo.name || "";
      if (typeof t === "string" && t.trim().length > 2) title = t.trim();
    }
    if (!title && typeof d.skuName === "string" && d.skuName.trim().length > 2) title = d.skuName.trim();
    if (!image && d.wareInfo && Array.isArray(d.wareInfo.wareImage) && d.wareInfo.wareImage[0]) {
      const imgObj = d.wareInfo.wareImage[0];
      image = normalizeJdImage(imgObj.small || imgObj.big || imgObj.url || imgObj);
    }
    if (!image && Array.isArray(d.wareImage) && d.wareImage[0]) {
      const imgObj = d.wareImage[0];
      image = normalizeJdImage(imgObj.small || imgObj.big || imgObj.url || imgObj);
    }
    if (d.priceInfo && typeof d.priceInfo === "object") {
      if (!price) price = toPrice(d.priceInfo.jprice) || toPrice(d.priceInfo.jdPrice) || toPrice(d.priceInfo.p) || toPrice(d.priceInfo.price);
      if (!handPrice) handPrice = toPrice(d.priceInfo.finalPrice) || toPrice(d.priceInfo.handPrice) || toPrice(d.priceInfo.yhPrice);
      if (!plusPrice) plusPrice = toPrice(d.priceInfo.plusPrice);
      if (d.priceInfo.priceTag && typeof d.priceInfo.priceTag === "string") jdTags.push(d.priceInfo.priceTag);
    }
    if (d.finalPrice && typeof d.finalPrice === "object") {
      const fp = toPrice(d.finalPrice.price);
      if (fp && (!handPrice || fp < handPrice)) handPrice = fp;
      if (d.finalPrice.title && typeof d.finalPrice.title === "string") jdTags.push(d.finalPrice.title);
    }
  }

  sku = sku || fallbackSku;
  if (!sku) return null;

  const candidates = [handPrice, plusPrice, price].filter(Boolean);
  const bestPrice = candidates.length ? Math.min.apply(null, candidates) : getCachedBatchPrice(sku);
  const priceSource = handPrice && bestPrice === handPrice ? "京东预估到手价" : plusPrice && bestPrice === plusPrice ? "京东PLUS价" : price ? "京东商详价" : "京东商详";

  return {
    sku,
    title,
    price: bestPrice,
    listPrice: price,
    plusPrice,
    image,
    source: priceSource,
    jdTags: Array.from(new Set(jdTags)).slice(0, 4),
    rawObj: obj,
  };
}

function parseJdH5Html(html, sku) {
  if (!html || typeof html !== "string") return null;
  let price = null;
  const exactFloor = html.match(
    /"priceFloor"\s*:\s*\{\s*"fontFamily"\s*:\s*"JDZH-Regular-Price"[\s\S]{0,240}?"jdPrice"\s*:\s*"([0-9]+(?:\.[0-9]{1,2})?)"/
  );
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
  if (skuNameM) {
    try { title = JSON.parse('"' + skuNameM[1] + '"'); } catch (_) { title = skuNameM[1]; }
  }
  if (!title) {
    const tm = html.match(/<title>([\s\S]*?)<\/title>/i);
    if (tm) title = tm[1].replace(/【图片\s*价格\s*品牌\s*评论】.*$/i, "").replace(/-京东\s*$/i, "").trim();
  }
  if (!price && /(?:京东验证|安全验证|访问验证|风险校验|系统繁忙|页面不存在)/.test(title)) {
    return null;
  }

  let image = "";
  const imgM = html.match(/"image"\s*:\s*\[\s*"([^"]+)"/);
  if (imgM) image = normalizeJdImage(imgM[1]);
  return { sku: String(sku), title: String(title || "").trim(), price, image, source: "京东H5实时价" };
}

async function fetchJdH5Product(sku, timeoutMs) {
  const resp = await $.httpFetch(
    {
      url: `https://item.m.jd.com/product/${sku}.html`,
      method: "GET",
      headers: { "User-Agent": UA_IOS_SAFARI, "Accept-Language": "zh-CN,zh;q=0.9" },
    },
    timeoutMs || 3800
  );
  if (resp.status < 200 || resp.status >= 300 || !resp.body) throw new Error("JD H5 HTTP " + resp.status);
  return parseJdH5Html(resp.body, sku);
}

// ======================== 模块 2：核心自研 Semantic SKU Matcher + 双轨 SMZDM 历史与跨平台引擎 ========================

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
    .replace(/【[^】]*】/g, " ")
    .replace(/\[[^\]]*\]/g, " ")
    .replace(/（[^）]*）/g, " ")
    .replace(/\([^)]*\)/g, " ")
    .replace(/(?:京东自营|官方旗舰店|自营旗舰店|顺丰包邮|包邮|现货|正品|新品|支持移动联通电信5G|双卡双待|全网通|图片\s*价格\s*品牌\s*评论|-京东|需预约购买)/gi, " ")
    .replace(/[\/|｜,，、+＋]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function buildSearchQueries(title) {
  const cleaned = cleanProductTitle(title);
  if (!cleaned) return [];
  const rawTokens = cleaned.split(" ").filter(Boolean);
  const tokens = [];
  for (const t of rawTokens) {
    // 跳过重复词或纯括号型号编码如 A2884
    if (tokens.length && tokens[tokens.length - 1].toLowerCase() === t.toLowerCase()) continue;
    if (/^[A-Z]\d{4}$/.test(t)) continue;
    tokens.push(t);
  }

  // 主精准查询词：若含强识别产品名（iPhone/iPad/AirPods/MacBook/Watch/WH-1000），去掉冗余英文品牌头提升中文爆料命中率
  const normTokens = tokens.filter((t, i) => !(i === 0 && /^(?:apple|dyson|sony)$/i.test(t) && tokens[1] && /^(?:iphone|ipad|airpods|macbook|watch|wh-|wf-|v\d+)/i.test(tokens[1])));
  const useTokens = normTokens.length >= 2 ? normTokens : tokens;

  let primary = "";
  for (const t of useTokens) {
    if ((primary + " " + t).trim().length > 26 && primary.length >= 8) break;
    primary = (primary + " " + t).trim();
    if (useTokens.length > 4 && primary.split(" ").length >= 4 && primary.length >= 12) break;
  }
  primary = primary || cleaned.slice(0, 22);

  // 宽搜兜底词（核心型号，前 2~3 个词）
  let broad = useTokens.slice(0, 3).join(" ").trim();
  if (broad.length > 18) broad = useTokens.slice(0, 2).join(" ").trim();

  const out = [primary];
  if (broad && broad.length >= 3 && broad.toLowerCase() !== primary.toLowerCase()) out.push(broad);
  return out;
}

function extractSpecs(text) {
  const s = String(text || "").toLowerCase();
  const storage = new Set();
  const vol = new Set();
  const modelMap = {}; // prefix -> Set(number) e.g. v -> {12}, xm -> {5}, iphone -> {16}
  let m;

  const reSt = /(\d+)\s*(tb|gb|g)(?![a-z])/g;
  while ((m = reSt.exec(s)) !== null) {
    const val = m[1] + (m[2] === "g" ? "gb" : m[2]);
    // 忽略 "5g" 网络制式，不与存储容量混淆
    if (val === "5gb" || val === "4gb") continue;
    storage.add(val);
  }

  const reVol = /(\d+)\s*(ml|l)(?![a-z])/g;
  while ((m = reVol.exec(s)) !== null) vol.add(m[1] + m[2]);

  // 提取典型型号家族（v12 / xm5 / s24 / m4 / iphone 16 / airpods 4）
  const reModel = /\b(iphone|ipad|watch|airpods|pixel|mate|pura|find|redmi|mi|xm|wh-1000xm|wf-1000xm|rtx|rx|v|g|s|k|m|z)\s*[- ]?(\d{1,4})\b/g;
  while ((m = reModel.exec(s)) !== null) {
    const pref = m[1].replace(/^wh-1000|^wf-1000/, "");
    if (!modelMap[pref]) modelMap[pref] = new Set();
    modelMap[pref].add(m[2]);
  }

  const multi = /[x×\*]\s*[2-9]|[2-9]\d*\s*(?:瓶|箱|支|台|个装|件装|双瓶|提装)/.test(s);
  return { storage, vol, modelMap, multi };
}

function hasIntersection(setA, setB) {
  for (const x of setA) if (setB.has(x)) return true;
  return false;
}

function parseDealPrice(priceStr) {
  if (!priceStr) return null;
  const s = String(priceStr);
  // 若出现“折合每件 xx 元 / 到手 xx 元”等，优先提取首段主价格
  const m = s.match(/([0-9]+(?:\.[0-9]{1,2})?)\s*(?:元|块|￥|¥)?/);
  return m ? toPrice(m[1]) : null;
}

function extractPromoBadge(row) {
  const tags = Array.isArray(row.article_tag_arr) ? row.article_tag_arr : [];
  const pText = String(row.article_price || "");
  const picks = [];
  if (tags.some((t) => /国补/.test(t)) || /国补|政府补贴/.test(pText)) picks.push("国补");
  if (tags.some((t) => /绝对值|历史低价/.test(t))) picks.push("绝对值");
  if (/需用券|用券|满减/.test(pText)) picks.push("用券");
  if (/百亿补贴/.test(pText) || tags.some((t) => /百亿补贴/.test(t))) picks.push("百亿补贴");
  return picks.slice(0, 2).join("·");
}

function filterAndAlignRows(rows, srcTitle, currentPrice) {
  if (!Array.isArray(rows) || !rows.length) return [];
  const srcLower = String(srcTitle || "").toLowerCase();
  const srcSpec = extractSpecs(srcLower);
  const srcHasPro = /\bpro\b/.test(srcLower);
  const qWords = (buildSearchQueries(srcTitle)[0] || "")
    .toLowerCase()
    .split(/\s+/)
    .filter((w) => w.length >= 2);

  const rawMatched = [];
  for (const row of rows) {
    if (!row || !row.article_title) continue;
    const t = String(row.article_title);
    const tl = t.toLowerCase();
    const pText = String(row.article_price || "");
    const p = parseDealPrice(pText);
    if (!p) continue;

    // 1. 相对当前价粗护栏
    if (currentPrice && currentPrice >= 30 && (p < currentPrice * 0.34 || p > currentPrice * 1.78)) continue;

    // 2. 对称互斥词拦截
    let conflict = false;
    for (const w of MUTEX_WORDS) {
      if (tl.includes(w) && !srcLower.includes(w)) { conflict = true; break; }
    }
    if (conflict) continue;
    if (/\bpro\b/.test(tl) && !srcHasPro) continue;
    if (/适用/.test(t) && !/适用/.test(srcLower)) continue;
    if (/(?:^|\s)租(?:\s|$)|月租|日租/.test(t) && !/租/.test(srcLower)) continue;

    // 3. 规格与同系列型号数字精确对齐
    const rowSpec = extractSpecs(tl);
    if (srcSpec.storage.size && rowSpec.storage.size && !hasIntersection(srcSpec.storage, rowSpec.storage)) continue;
    if (srcSpec.vol.size && rowSpec.vol.size && !hasIntersection(srcSpec.vol, rowSpec.vol)) continue;
    if (rowSpec.multi && !srcSpec.multi) continue;

    // 检查同前缀型号冲突（例如原商品是 V12，爆料里含 V9 且标成 V9 吸尘器）
    let modelConflict = false;
    for (const pref of Object.keys(srcSpec.modelMap)) {
      if (rowSpec.modelMap[pref] && rowSpec.modelMap[pref].size) {
        const srcNums = srcSpec.modelMap[pref];
        const rowNums = rowSpec.modelMap[pref];
        // 若爆料中出现了不同于原商品的同系列代号（如 V9 vs V12），视为混写/串型
        for (const n of rowNums) {
          if (!srcNums.has(n)) { modelConflict = true; break; }
        }
      }
      if (modelConflict) break;
    }
    if (modelConflict) continue;

    // 4. 关键词重合度校验（含中英文品牌同义词归一化）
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
    const worthy = Number(row.article_worthy) || 0;
    const unworthy = Number(row.article_unworthy) || 0;
    const expired = Boolean(row.article_is_timeout) || /过期|售罄/.test(pText);
    const badge = extractPromoBadge(row);

    rawMatched.push({
      d,
      ts: tsSec * 1000,
      p,
      note: badge || pText.replace(/^过期\s*\|\s*/, "").slice(0, 18),
      priceText: pText.replace(/^过期\s*\|\s*/, "").trim() || fmtYuan(p),
      mall: String(row.article_mall || ""),
      date: d ? d.slice(5) : String(row.article_date || ""),
      title: t.slice(0, 68),
      url: String(row.article_url || ""),
      worthy,
      unworthy,
      expired,
      overlap,
    });
  }

  if (rawMatched.length < 4) return rawMatched;

  // 5. 统计学中位数离群清洗（斩杀漏网的子型号/误标极端低价，如 621 元茅台1935、3599 元误标机）
  const sortedP = rawMatched.map((x) => x.p).sort((a, b) => a - b);
  const med = sortedP[Math.floor(sortedP.length / 2)];
  const lowBound = med * 0.58;
  const highBound = med * 1.65;
  return rawMatched.filter((x) => x.p >= lowBound && x.p <= highBound);
}

function dedupeSortPoints(points) {
  const byDay = {};
  for (const pt of points) {
    if (!pt || !pt.d || !pt.p) continue;
    const cur = byDay[pt.d];
    if (!cur || pt.p < cur.p || (!cur.note && pt.note)) {
      byDay[pt.d] = {
        d: pt.d,
        p: pt.p,
        note: pt.note || (cur && cur.note) || "",
        url: pt.url || (cur && cur.url) || "",
      };
    }
  }
  return Object.keys(byDay).sort().map((d) => byDay[d]);
}

async function smzdmList(params, timeoutMs) {
  const qs = Object.keys(params)
    .map((k) => encodeURIComponent(k) + "=" + encodeURIComponent(String(params[k])))
    .join("&");
  const resp = await $.httpFetch(
    {
      url: "https://api.smzdm.com/v1/list?" + qs,
      method: "GET",
      headers: { "User-Agent": UA_SMZDM, Accept: "application/json" },
    },
    timeoutMs || 3200
  );
  if (resp.status < 200 || resp.status >= 300) throw new Error("SMZDM HTTP " + resp.status);
  const json = JSON.parse(resp.body);
  const data = json && json.data;
  if (!data || typeof data !== "object" || Array.isArray(data)) return { total: 0, rows: [] };
  return { total: Number(data.total_num) || 0, rows: Array.isArray(data.rows) ? data.rows : [] };
}

async function fetchSmzdmDualEngine(title, currentPrice, deadline) {
  const queries = buildSearchQueries(title);
  if (!queries.length) {
    return { source: "值得买实付引擎", query: "", fetchedAt: Date.now(), points: [], mallCompare: [], deals: [], error: "商品标题为空" };
  }

  const primaryQ = queries[0];
  const rem = () => Math.max(1200, Math.min(3400, deadline - Date.now()));

  // 双轨并发：轨道 A（纯京东 100 条历史实付曲线）+ 轨道 B（全网 40 条跨平台同款实时比价）
  const [jdPage1, allPage1] = await Promise.all([
    smzdmList({ keyword: primaryQ, type: "youhui", mall_id: "183", limit: 100, offset: 0 }, rem()).catch(() => ({ total: 0, rows: [] })),
    smzdmList({ keyword: primaryQ, type: "home", limit: 40, offset: 0 }, rem()).catch(() => ({ total: 0, rows: [] })),
  ]);

  let usedQuery = primaryQ;
  let jdRows = jdPage1.rows.slice();
  let allRows = allPage1.rows.slice();

  let jdAligned = filterAndAlignRows(jdRows, title, currentPrice);
  let allAligned = filterAndAlignRows(allRows, title, currentPrice);

  // 若热门商品首页 100 条跨度 < 120 天且时间充裕，智能跳页补拉远期 618/双11 数据点
  if (jdRows.length >= 90 && jdAligned.length >= 5 && Date.now() + 1800 < deadline) {
    const dates = jdAligned.map((x) => x.d).filter(Boolean).sort();
    const oldest = dates[0];
    if (oldest && oldest > daysAgoStr(150)) {
      const jumpOffset = Math.min(Math.max(100, Math.floor(jdPage1.total * 0.35)), 260);
      try {
        const jdPage2 = await smzdmList({ keyword: primaryQ, type: "youhui", mall_id: "183", limit: 60, offset: jumpOffset }, rem());
        if (jdPage2.rows.length) {
          jdAligned = filterAndAlignRows(jdRows.concat(jdPage2.rows), title, currentPrice);
        }
      } catch (_) {}
    }
  }

  // 若精准关键词命中太少且有宽搜备选词，自动放宽一次检索
  if (jdAligned.length < 3 && queries[1] && Date.now() + 1600 < deadline) {
    try {
      const [bJd, bAll] = await Promise.all([
        smzdmList({ keyword: queries[1], type: "youhui", mall_id: "183", limit: 80, offset: 0 }, rem()).catch(() => ({ total: 0, rows: [] })),
        smzdmList({ keyword: queries[1], type: "home", limit: 35, offset: 0 }, rem()).catch(() => ({ total: 0, rows: [] })),
      ]);
      const bJdAligned = filterAndAlignRows(bJd.rows, title, currentPrice);
      const bAllAligned = filterAndAlignRows(bAll.rows, title, currentPrice);
      if (bJdAligned.length > jdAligned.length) {
        jdAligned = bJdAligned;
        usedQuery = queries[1];
      }
      if (bAllAligned.length > allAligned.length) allAligned = bAllAligned;
    } catch (_) {}
  }

  // 合并全网流里的京东记录进京东历史曲线（补齐最近几天的最新实付价）
  const jdFromHome = allAligned.filter((x) => x.mall === "京东");
  const jdMerged = jdAligned.concat(jdFromHome);
  const points = dedupeSortPoints(jdMerged.filter((x) => x.d));

  // 用现价或京东历史中位数作为跨平台比价强锚点，防止未取到现价时漏进低价配件（如 ¥82 电池/壳）
  let anchorPrice = toPrice(currentPrice);
  if (!anchorPrice && points.length) {
    const sp = points.map((x) => x.p).sort((a, b) => a - b);
    anchorPrice = sp[Math.floor(sp.length / 2)];
  }
  const cleanAll = anchorPrice
    ? allAligned.filter((x) => x.p >= anchorPrice * 0.42 && x.p <= anchorPrice * 1.65)
    : allAligned;

  // 生成全网跨平台同款比价矩阵（按平台聚合近 90 天最低实付价）
  const d90 = daysAgoStr(90);
  const byMall = {};
  for (const item of cleanAll.concat(jdAligned.slice(0, 20))) {
    if (!item.mall || (item.d && item.d < d90)) continue;
    if (anchorPrice && (item.p < anchorPrice * 0.42 || item.p > anchorPrice * 1.65)) continue;
    const mallKey = normalizeMallName(item.mall);
    const prev = byMall[mallKey];
    if (!prev || item.p < prev.p) {
      byMall[mallKey] = {
        mall: mallKey,
        price: item.p,
        priceText: item.priceText,
        date: item.date,
        d: item.d,
        url: item.url,
        title: item.title,
        expired: item.expired,
      };
    }
  }
  const mallCompare = Object.keys(byMall)
    .map((k) => byMall[k])
    .sort((a, b) => a.price - b.price)
    .slice(0, 6);

  // 精选近期 Top 6 爆料卡片（优先未过期 + 高重合 + 低价 + 高值率）
  const deals = cleanAll
    .concat(jdAligned.slice(0, 10))
    .filter((v, i, arr) => arr.findIndex((x) => x.url === v.url) === i)
    .map((x) => {
      const ratio = x.worthy + x.unworthy > 0 ? x.worthy / (x.worthy + x.unworthy) : 0.6;
      const pScore = currentPrice ? Math.max(0, 1 - x.p / (currentPrice * 1.4)) : 0.5;
      const score = x.overlap * 40 + pScore * 25 + ratio * 20 + (x.expired ? 0 : 15);
      return Object.assign({ _s: score }, x);
    })
    .sort((a, b) => b._s - a._s)
    .slice(0, 6)
    .map(({ _s, overlap, ts, ...rest }) => rest);

  return {
    source: "值得买实付引擎",
    query: usedQuery,
    fetchedAt: Date.now(),
    points,
    mallCompare,
    deals,
    error: points.length || deals.length ? null : "全网暂未收录该长尾款爆料（已自动启用本机精准追踪）",
  };
}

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

// ======================== 模块 3：可选慢慢买 Web 增强源（不再依赖慢慢买 App） ========================

function captureMmbWebCred(headers) {
  const auth = headerGet(headers, "authorization");
  const cookie = headerGet(headers, "cookie");
  if (!auth && !/(?:mmb|uid|user|token|auth)/i.test(cookie)) return false;
  const prev = $.readJSON(KEYS.MMB_WEB, null);
  if (prev && prev.authorization === auth && prev.cookie === cookie) return false;
  const ua = headerGet(headers, "user-agent") || UA_IOS_SAFARI;
  $.write({ authorization: auth, cookie, ua, capturedAt: Date.now() }, KEYS.MMB_WEB);
  logDiag("AUTH", "已捕获慢慢买 Web 可选凭据");
  return true;
}

function buildMmbWebToken(params) {
  let signStr = MMB_WEB_SALT;
  Object.keys(params).sort().forEach((k) => { signStr += encodeRFC3986(k) + encodeRFC3986(params[k]); });
  return md5((signStr + MMB_WEB_SALT).toUpperCase()).toUpperCase();
}

function parseTrendPoints(rawTrend) {
  const points = [];
  if (!rawTrend) return points;
  if (Array.isArray(rawTrend)) {
    for (const row of rawTrend) {
      if (!Array.isArray(row) || row.length < 2) continue;
      let ts = Number(row[0]);
      if (!isFinite(ts) || ts <= 0) continue;
      if (ts < 1e12) ts *= 1000;
      const p = toPrice(row[1]);
      if (p) points.push({ d: formatDate(ts), p, note: row[2] ? String(row[2]).trim() : "" });
    }
    return dedupeSortPoints(points);
  }
  const str = String(rawTrend);
  const re = /\[([^\[\]]+)\]/g;
  let m;
  while ((m = re.exec(str)) !== null) {
    const inner = m[1];
    const utcM = inner.match(/Date\.UTC\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*\)/);
    if (utcM) {
      const ts = Date.UTC(Number(utcM[1]), Number(utcM[2]), Number(utcM[3]));
      const rest = inner.slice(inner.indexOf(")") + 1).replace(/^\s*,\s*/, "").split(",");
      const p = toPrice(rest[0]);
      const note = rest.slice(1).join(",").replace(/^["'\s]+|["'\s]+$/g, "");
      if (p) points.push({ d: formatDate(ts), p, note });
      continue;
    }
    const parts = inner.split(",");
    if (parts.length < 2) continue;
    let ts = Number(parts[0].trim());
    if (!isFinite(ts) || ts <= 0) continue;
    if (ts < 1e12) ts *= 1000;
    const p = toPrice(parts[1].trim());
    const note = parts.slice(2).join(",").replace(/^["'\s]+|["'\s]+$/g, "");
    if (p) points.push({ d: formatDate(ts), p, note });
  }
  return dedupeSortPoints(points);
}

async function fetchMmbWebOptional(sku, timeoutMs) {
  const cred = $.readJSON(KEYS.MMB_WEB, null);
  if (!cred || (!cred.authorization && !cred.cookie)) return null;
  const params = { method: "getHistoryTrend", key: `https://item.jd.com/${sku}.html`, t: String(Date.now()) };
  params.token = buildMmbWebToken(params);
  const body = Object.keys(params).map((k) => encodeURIComponent(k) + "=" + encodeURIComponent(params[k])).join("&");
  const headers = {
    "User-Agent": cred.ua || UA_IOS_SAFARI,
    "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
    Origin: "https://tool.manmanbuy.com",
    Referer: "https://tool.manmanbuy.com/HistoryLowest.aspx",
    "X-Requested-With": "XMLHttpRequest",
  };
  if (cred.authorization) headers.Authorization = cred.authorization;
  if (cred.cookie) headers.Cookie = cred.cookie;
  const resp = await $.httpFetch({ url: "https://tool.manmanbuy.com/api.ashx", method: "POST", headers, body }, timeoutMs || 2500);
  if (resp.status < 200 || resp.status >= 300) return null;
  const json = JSON.parse(resp.body);
  if (json.code !== 0 || !json.data) return null;
  const points = parseTrendPoints(json.data.datePrice || json.data.jiagequshiyh || json.data.trend);
  return points.length ? { source: "慢慢买Web", fetchedAt: Date.now(), points } : null;
}

// ======================== 模块 4：量化决策与防先涨后降分析 ========================

function minInPoints(points, sinceDate) {
  let best = null;
  for (const pt of points) {
    if (sinceDate && pt.d < sinceDate) continue;
    if (!best || pt.p < best.p || (pt.p === best.p && pt.d > best.d)) best = { p: pt.p, d: pt.d, note: pt.note || "", url: pt.url || "" };
  }
  return best;
}

function promoWindowMin(points, startMD, endMD) {
  let yr = null, best = null;
  for (let i = points.length - 1; i >= 0; i--) {
    const pt = points[i], md = pt.d.slice(5), y = pt.d.slice(0, 4);
    if (md >= startMD && md <= endMD) {
      if (!yr) yr = y;
      if (y !== yr) break;
      if (!best || pt.p < best.p) best = { p: pt.p, d: pt.d, note: pt.note || "", url: pt.url || "" };
    }
  }
  return best;
}

function detectInflation(points, currentPrice) {
  if (!currentPrice || points.length < 7) return { inflated: false, reason: "" };
  const d30 = daysAgoStr(30), d75 = daysAgoStr(75);
  const recent = points.filter((pt) => pt.d >= d30);
  const earlier = points.filter((pt) => pt.d >= d75 && pt.d < d30);
  if (recent.length < 3 || earlier.length < 3) return { inflated: false, reason: "" };
  const ep = earlier.map((x) => x.p).sort((a, b) => a - b);
  const preBase = ep[Math.floor(ep.length / 2)];
  let peak = recent[0];
  for (const pt of recent) if (pt.p > peak.p) peak = pt;
  if (peak.p >= preBase * 1.08 && currentPrice <= peak.p * 0.96 && currentPrice >= preBase * 1.02) {
    return { inflated: true, reason: `疑似先涨后降：近期先涨至${fmtYuan(peak.p)}(${peak.d})再降至${fmtYuan(currentPrice)}，仍高于前期常态价${fmtYuan(preBase)}` };
  }
  return { inflated: false, reason: "" };
}

function analyzePrices(currentPrice, historyPoints, localPoints, mallCompare) {
  const merged = dedupeSortPoints([].concat(historyPoints || []).concat(localPoints || []));
  const cheapestMall = Array.isArray(mallCompare) && mallCompare.length ? mallCompare[0] : null;
  const otherMallCheaper =
    cheapestMall && currentPrice && cheapestMall.mall !== "京东" && cheapestMall.price < currentPrice * 0.96
      ? cheapestMall
      : null;

  if (!merged.length) {
    return {
      grade: "unknown",
      badge: "📌 本地首录",
      verdict: otherMallCheaper
        ? `已开启本机追踪；注意 ${otherMallCheaper.mall} 近期低至${fmtYuan(otherMallCheaper.price)}`
        : "已记录本机精准起点价，后续逛该商品或定时盯盘将持续沉淀曲线",
      inflated: false,
      inflatedReason: "",
      percentile: null,
      pointCount: 0,
      stats: { cheapestMall },
    };
  }

  const allMin = minInPoints(merged, null);
  const d30Min = minInPoints(merged, daysAgoStr(30));
  const d90Min = minInPoints(merged, daysAgoStr(90));
  const d180Min = minInPoints(merged, daysAgoStr(180));
  const d365Min = minInPoints(merged, daysAgoStr(365));
  const p618 = promoWindowMin(merged, "05-30", "06-20");
  const p1111 = promoWindowMin(merged, "10-30", "11-12");

  const sorted = merged.map((x) => x.p).sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)];
  const avg = Math.round((sorted.reduce((s, v) => s + v, 0) / sorted.length) * 100) / 100;
  const cur = toPrice(currentPrice) || merged[merged.length - 1].p;
  const percentile = sorted.length >= 2 ? Math.round((sorted.filter((v) => v <= cur).length / sorted.length) * 100) : null;
  const infl = detectInflation(merged, cur);

  let grade = "normal", badge = "🟡 常态区间", verdict = "";
  if (merged.length === 1) {
    grade = "unknown";
    badge = "📌 本地首录";
    verdict = otherMallCheaper
      ? `${otherMallCheaper.mall} 近期同款低至${fmtYuan(otherMallCheaper.price)}(${diffText(cur, otherMallCheaper.price)})`
      : "已收录本机精准 SKU 价格，建议加入盯盘持续监控";
  } else {
    // 排除仅含“今天”单点的 90 天窗口，避免将历史高位误判成“近期低位”
    const histOnly = merged.filter((pt) => pt.d < todayStr());
    const d90Hist = minInPoints(histOnly, daysAgoStr(90));
    const refBase = (d90Hist && d90Hist.p) || (allMin && allMin.p);
    const refLabel = d90Hist ? "近90天京东低价" : "历史低价";
    if (cur <= allMin.p * 1.02 && (percentile === null || percentile <= 35)) {
      grade = "low";
      badge = "🔥 历史好价";
      verdict = `接近/击穿京东实付史低${fmtYuan(allMin.p)}，值得直接冲`;
    } else if (infl.inflated) {
      grade = "high";
      badge = "⚠️ 先涨后降";
      verdict = infl.reason;
    } else if ((cur <= refBase * 1.04 || (percentile !== null && percentile <= 22)) && (percentile === null || percentile <= 45)) {
      grade = "good";
      badge = "🟢 近期低位";
      verdict = `处于历史低位(前${percentile || 20}%)，低于均价${fmtYuan(avg)}`;
    } else if (cur >= refBase * 1.15 || cur >= median * 1.08) {
      grade = "high";
      badge = "🔴 偏高预警";
      verdict = `比${refLabel}${fmtYuan(refBase)}高出${Math.round(((cur - refBase) / refBase) * 100)}%，建议先盯盘或看券`;
    } else {
      grade = "normal";
      badge = "🟡 常态区间";
      verdict = `距历史低价${fmtYuan(allMin.p)}差${fmtYuan(Math.max(0, cur - allMin.p))}，可凑单/蹲国补`;
    }
    if (otherMallCheaper && grade !== "low") {
      verdict += `；另 ${otherMallCheaper.mall} 曾低至${fmtYuan(otherMallCheaper.price)}`;
    }
  }

  return {
    grade, badge, verdict, inflated: infl.inflated, inflatedReason: infl.reason,
    percentile, pointCount: merged.length,
    stats: { allMin, d30Min, d90Min, d180Min, d365Min, p618, p1111, median, avg, cheapestMall },
  };
}

// ======================== 模块 5：存储管理、总调度与通知 ========================

function updateLocalHistoryPoint(item, price) {
  if (!Array.isArray(item.localPoints)) item.localPoints = [];
  const p = toPrice(price);
  if (!p) return;
  const d = todayStr();
  const idx = item.localPoints.findIndex((pt) => pt.d === d);
  if (idx >= 0) item.localPoints[idx].p = Math.min(item.localPoints[idx].p, p);
  else {
    item.localPoints.push({ d, p });
    item.localPoints.sort((a, b) => (a.d < b.d ? -1 : a.d > b.d ? 1 : 0));
    if (item.localPoints.length > 365) item.localPoints = item.localPoints.slice(-365);
  }
}

function saveItemSnapshot(sku, snapshot) {
  $.write(snapshot, KEYS.ITEM_PREFIX + sku);
  let idx = $.readJSON(KEYS.HIST_IDX, []);
  idx = [sku].concat(idx.filter((x) => x !== sku));
  if (idx.length > 150) {
    const watchSet = new Set(($.readJSON(KEYS.WATCH, []) || []).map((w) => w.sku));
    for (const oldSku of idx.slice(150)) if (!watchSet.has(oldSku)) $.write("", KEYS.ITEM_PREFIX + oldSku);
    idx = idx.slice(0, 150);
  }
  $.write(idx, KEYS.HIST_IDX);

  let recent = $.readJSON(KEYS.RECENT, []);
  recent = [{
    sku,
    title: snapshot.title || "京东商品 " + sku,
    image: snapshot.image || "",
    price: snapshot.currentPrice,
    allMin: snapshot.analysis && snapshot.analysis.stats && snapshot.analysis.stats.allMin ? snapshot.analysis.stats.allMin.p : null,
    badge: (snapshot.analysis && snapshot.analysis.badge) || "",
    at: Date.now(),
  }].concat(recent.filter((r) => r && r.sku !== sku));
  $.write(recent.slice(0, 30), KEYS.RECENT);
}

function shouldDebounce(sku, sec) {
  if (!sec || sec <= 0) return false;
  const map = $.readJSON(KEYS.DEBOUNCE, {});
  const now = Date.now();
  for (const k of Object.keys(map)) if (now - map[k] > 600000) delete map[k];
  if (now - (map[sku] || 0) < sec * 1000) return true;
  map[sku] = now;
  $.write(map, KEYS.DEBOUNCE);
  return false;
}

async function queryFullProductPrice(product, opts) {
  const cfg = getCfg();
  const forceRefresh = Boolean(opts && opts.forceRefresh);
  const deadline = Date.now() + ((opts && opts.budgetMs) || 7500);

  const sku = String(product.sku);
  const existing = $.readJSON(KEYS.ITEM_PREFIX + sku, null) || {
    sku, title: "", image: "", currentPrice: null, localPoints: [], smzdm: null, mmbWeb: null,
  };

  let title = product.title || existing.title || "";
  let currentPrice = toPrice(product.price) || null;
  let priceSource = product.source || "";
  let image = product.image || existing.image || "";

  if ((!currentPrice || !title || !image) && Date.now() + 1400 < deadline) {
    try {
      const h5 = await fetchJdH5Product(sku, Math.min(3200, deadline - Date.now()));
      if (h5) {
        if (!currentPrice && h5.price) { currentPrice = h5.price; priceSource = h5.source; }
        if (!title && h5.title) title = h5.title;
        if (!image && h5.image) image = h5.image;
      }
    } catch (e) {
      logDiag("H5", "H5补齐失败 " + sku, e.message);
    }
  }
  if (!currentPrice && existing.currentPrice) {
    currentPrice = existing.currentPrice;
    priceSource = priceSource || "上次缓存价";
  }
  if (currentPrice) updateLocalHistoryPoint(existing, currentPrice);

  const cacheMs = Math.max(1, cfg.cacheHours || 4) * 3600000;
  const needSmzdm =
    title &&
    (forceRefresh || !existing.smzdm || !existing.smzdm.fetchedAt || Date.now() - existing.smzdm.fetchedAt > cacheMs);

  const smzdmTask = needSmzdm
    ? fetchSmzdmDualEngine(title, currentPrice, deadline).catch((e) => {
        logDiag("SMZDM", "查询失败 " + sku, e.message);
        return existing.smzdm || { source: "值得买实付引擎", fetchedAt: Date.now(), query: "", points: [], mallCompare: [], deals: [], error: e.message };
      })
    : Promise.resolve(existing.smzdm || { source: "值得买实付引擎", fetchedAt: 0, query: "", points: [], mallCompare: [], deals: [] });

  const mmbWebTask =
    cfg.useMmbWeb && $.readJSON(KEYS.MMB_WEB, null) && (forceRefresh || !existing.mmbWeb || Date.now() - (existing.mmbWeb.fetchedAt || 0) > cacheMs)
      ? fetchMmbWebOptional(sku, 2400).catch(() => existing.mmbWeb || null)
      : Promise.resolve(existing.mmbWeb || null);

  const [smzdm, mmbWeb] = await Promise.all([smzdmTask, mmbWebTask]);

  const combinedHistory = dedupeSortPoints([].concat((smzdm && smzdm.points) || []).concat((mmbWeb && mmbWeb.points) || []));
  const analysis = analyzePrices(currentPrice, combinedHistory, existing.localPoints, (smzdm && smzdm.mallCompare) || []);

  const snapshot = {
    sku,
    title: title || "京东商品 " + sku,
    image,
    currentPrice,
    listPrice: product.listPrice || existing.listPrice || null,
    plusPrice: product.plusPrice || existing.plusPrice || null,
    jdTags: product.jdTags || existing.jdTags || [],
    priceSource,
    updatedAt: Date.now(),
    localPoints: existing.localPoints || [],
    smzdm,
    mmbWeb,
    external: {
      source: mmbWeb && mmbWeb.points && mmbWeb.points.length ? "值得买实付+慢买Web" : "值得买实付引擎",
      fetchedAt: (smzdm && smzdm.fetchedAt) || Date.now(),
      points: combinedHistory,
      error: smzdm && smzdm.error,
    },
    analysis,
  };

  saveItemSnapshot(sku, snapshot);
  return snapshot;
}

function buildNotificationPayload(snap) {
  const a = snap.analysis || {};
  const st = a.stats || {};
  const title = `${a.badge || "📊 比价"} · ${snap.currentPrice ? fmtYuan(snap.currentPrice) : "查价完成"}`;
  const sub = snap.title.length > 34 ? snap.title.slice(0, 34) + "…" : snap.title;

  const lines = [];
  if (a.verdict) lines.push(a.verdict);

  if ((a.pointCount || 0) >= 2) {
    const r1 = [];
    if (st.allMin) r1.push(`史低 ${fmtYuan(st.allMin.p)}(${st.allMin.d.slice(2)})`);
    if (st.d30Min) r1.push(`30天 ${fmtYuan(st.d30Min.p)}`);
    if (r1.length) lines.push("📉 " + r1.join("  |  "));

    const r2 = [];
    if (st.d90Min) r2.push(`90天 ${fmtYuan(st.d90Min.p)}`);
    if (st.d180Min) r2.push(`180天 ${fmtYuan(st.d180Min.p)}`);
    if (r2.length) lines.push("📅 " + r2.join("  |  "));

    const promo = [];
    if (st.p618) promo.push(`618 ${fmtYuan(st.p618.p)}`);
    if (st.p1111) promo.push(`双11 ${fmtYuan(st.p1111.p)}`);
    if (promo.length) lines.push("🏷️ " + promo.join("  |  "));
  } else if (st.allMin) {
    lines.push(`📉 本机首录 ${fmtYuan(st.allMin.p)}(${st.allMin.d.slice(2)}) · 后续自动追踪曲线`);
  }

  const mc = (snap.smzdm && snap.smzdm.mallCompare) || [];
  if (mc.length) {
    lines.push("🌐 全网: " + mc.slice(0, 3).map((m) => `${m.mall}${fmtYuan(m.price)}`).join(" | "));
  }
  lines.push(`👉 点此查看交互走势图与全网比价 [${a.pointCount || 0}天]`);

  const attach = { openUrl: `${PANEL_BASE}/panel?sku=${snap.sku}` };
  if (snap.image) attach.mediaUrl = snap.image;
  return { title, sub, body: lines.join("\n"), attach };
}

function buildEmbeddedBoardText(snap) {
  const a = snap.analysis || {};
  const st = a.stats || {};
  const lines = [];

  // 第 1 行：买点评级 + 一句话结论
  const headline = a.verdict ? `${a.badge || "📊 比价"} · ${a.verdict}` : `${a.badge || "📊 比价"} · ${fmtYuan(snap.currentPrice)}`;
  lines.push(headline);

  // 第 2~4 行：多周期最低价与 618/双11 锚点
  if ((a.pointCount || 0) >= 2) {
    const r1 = [];
    if (st.allMin) r1.push(`史低 ${fmtYuan(st.allMin.p)}(${st.allMin.d.slice(2)})`);
    if (st.d30Min) r1.push(`30天 ${fmtYuan(st.d30Min.p)}`);
    if (r1.length) lines.push("📉 " + r1.join("  |  "));

    const r2 = [];
    if (st.d90Min) r2.push(`90天 ${fmtYuan(st.d90Min.p)}`);
    if (st.d180Min) r2.push(`180天 ${fmtYuan(st.d180Min.p)}`);
    if (r2.length) lines.push("📅 " + r2.join("  |  "));

    const promo = [];
    if (st.p618) promo.push(`618 ${fmtYuan(st.p618.p)}`);
    if (st.p1111) promo.push(`双11 ${fmtYuan(st.p1111.p)}`);
    if (promo.length) lines.push("🏷️ " + promo.join("  |  "));
  } else {
    lines.push(`📌 本机已收录 ${fmtYuan(snap.currentPrice)}(${todayStr().slice(2)}) · 后续逛此商品自动记录走势`);
  }

  // 第 5 行：全网跨平台同款比价
  const mc = (snap.smzdm && snap.smzdm.mallCompare) || [];
  if (mc.length) {
    lines.push("🌐 全网: " + mc.slice(0, 3).map((m) => `${m.mall}${fmtYuan(m.price)}`).join(" · "));
  }

  return lines.join("\n");
}

function gradeColor(grade) {
  if (grade === "low" || grade === "good") return "#16a34a";
  if (grade === "high") return "#e11d48";
  if (grade === "normal") return "#d97706";
  return "#2563eb";
}

function trySafeInjectFloors(rawObj, snap) {
  try {
    if (!rawObj || typeof rawObj !== "object") return null;
    const a = snap.analysis || {};
    const adText = buildEmbeddedBoardText(snap);
    const linkText = a.pointCount >= 2 ? ` 📈 查看${a.pointCount}天互动走势图与全网比价 →` : " 📈 查全网同款 / 加入降价盯盘 →";
    const linkUrl = `${PANEL_BASE}/panel?sku=${snap.sku}`;
    const textColor = gradeColor(a.grade);

    // 兼容顶层 floors 与 data.floors
    const root = Array.isArray(rawObj.floors) ? rawObj : rawObj.data && Array.isArray(rawObj.data.floors) ? rawObj.data : null;

    if (root && Array.isArray(root.floors) && root.floors.length) {
      const floors = root.floors;
      const existingAdIdx = floors.findIndex((f) => f && f.mId === "bpAdword");

      // 策略 1：若原响应已有 bpAdword，深度克隆其原版合法 schema，插在紧上方并默认不折叠，100% 兼容当前京东客户端版本
      if (existingAdIdx >= 0) {
        const template = JSON.parse(JSON.stringify(floors[existingAdIdx]));
        if (!template.data || typeof template.data !== "object") template.data = {};
        if (!template.data.ad || typeof template.data.ad !== "object") template.data.ad = {};
        template.data.ad.adword = adText;
        template.data.ad.textColor = textColor;
        template.data.ad.color = "#e11d48";
        template.data.ad.hasFold = false;
        template.data.ad.newALContent = true;
        template.data.ad.adLinkContent = linkText;
        template.data.ad.adLink = linkUrl;
        // 避免与原楼层 refId 碰撞导致客户端去重隐藏
        if (template.refId) template.refId = String(template.refId) + "_jdpp";
        floors.splice(existingAdIdx, 0, template);
        return JSON.stringify(rawObj);
      }

      // 策略 2：原响应无 bpAdword，智能定位标题/价格楼层正下方插入标准 bpAdword 楼层
      let insertAt = -1;
      let targetSortId = 13;
      for (let i = 0; i < floors.length; i++) {
        const f = floors[i];
        if (!f) continue;
        if (/^(?:bpName|bpTitle|bpMasterdata|bpWareName)$/i.test(String(f.mId || ""))) {
          insertAt = i + 1;
          if (isFinite(Number(f.sortId))) targetSortId = Number(f.sortId) + 1;
          break;
        }
      }
      if (insertAt < 0) {
        insertAt = 0;
        for (let i = 0; i < floors.length; i++) {
          if (floors[i] && Number(floors[i].sortId) > 13) {
            insertAt = i;
            break;
          }
        }
      }

      const floor = {
        bId: "eCustom_flo_199",
        cf: { bgc: "#ffffff", spl: "empty" },
        data: {
          ad: {
            adword: adText,
            textColor,
            color: "#e11d48",
            newALContent: true,
            hasFold: false,
            class: "com.jd.app.server.warecoresoa.domain.AdWordInfo.AdWordInfo",
            adLinkContent: linkText,
            adLink: linkUrl,
          },
        },
        mId: "bpAdword",
        refId: "eAdword_0000000028_jdpp",
        sortId: targetSortId,
      };
      floors.splice(insertAt, 0, floor);
      return JSON.stringify(rawObj);
    }

    // 策略 3：兼容 wareBusiness.style / 精简结构（无 floors 但含 others）
    const styleRoot = rawObj.others || (rawObj.data && rawObj.data.others);
    if (styleRoot && typeof styleRoot === "object") {
      styleRoot.ad = Object.assign({}, styleRoot.ad || {}, {
        adword: adText,
        textColor,
        color: "#e11d48",
        hasFold: false,
        newALContent: true,
        adLinkContent: linkText,
        adLink: linkUrl,
      });
      return JSON.stringify(rawObj);
    }

    return null;
  } catch (e) {
    logDiag("INJECT", "商详楼层内嵌失败", e.message);
    return null;
  }
}

function escapeHtml(s) {
  return String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

// 京东 App 商详内嵌图文页 (in.m.jd.com/product/graphext/{sku}.html) 原生全功能比价看板：
// 直接内嵌在商品详情页正中：买点评级 + 手势交互式 SVG 折线图 + 历史价表格 + 全网跨平台比价 + 精选攻略
function renderGraphextWidget(snap) {
  const a = snap.analysis || {};
  const st = a.stats || {};
  const color = gradeColor(a.grade);
  const mc = (snap.smzdm && snap.smzdm.mallCompare) || [];
  const deals = (snap.smzdm && snap.smzdm.deals) || [];
  const pts = dedupeSortPoints([].concat((snap.external && snap.external.points) || []).concat(snap.localPoints || []));
  const panelUrl = `${PANEL_BASE}/panel?sku=${snap.sku}`;

  // 构建表格行（史低 / 30天 / 90天 / 180天 / 618 / 双11）
  const cur = toPrice(snap.currentPrice);
  const tableRows = [];
  if (cur) tableRows.push({ name: "当前价格", date: todayStr(), price: cur, diff: snap.priceSource || "实时", cls: "cur" });
  const pushRow = (name, obj) => {
    if (!obj || !obj.p) return;
    const d = cur ? Math.round((cur - obj.p) * 100) / 100 : null;
    let diffStr = "-", cls = "";
    if (d !== null) {
      if (Math.abs(d) < 0.01) { diffStr = "持平"; cls = "down"; }
      else if (d > 0) { diffStr = `↑¥${d}`; cls = "up"; }
      else { diffStr = `↓¥${Math.abs(d)}`; cls = "down"; }
    }
    tableRows.push({ name, date: obj.d || "-", price: obj.p, diff: diffStr, cls });
  };
  pushRow("实付史低", st.allMin);
  pushRow("30天最低", st.d30Min);
  pushRow("90天最低", st.d90Min);
  pushRow("180天最低", st.d180Min);
  pushRow("618大促", st.p618);
  pushRow("双11大促", st.p1111);

  const tableHtml = tableRows
    .map(
      (r) =>
        `<tr><td>${escapeHtml(r.name)}</td><td class="jdpp-dt">${escapeHtml(r.date)}</td><td class="jdpp-pr">${fmtYuan(r.price)}</td><td class="jdpp-df ${r.cls}">${escapeHtml(r.diff)}</td></tr>`
    )
    .join("");

  const mallHtml = mc.length
    ? `<div class="jdpp-sec-t"><span>🌐 全网跨平台同款比价（近90天）</span><span class="jdpp-mut">点击看攻略</span></div><div class="jdpp-malls">${mc
        .slice(0, 4)
        .map(
          (m, idx) =>
            `<a class="jdpp-mall ${idx === 0 ? "best" : ""}" href="${escapeHtml(m.url)}"><div class="jdpp-mn">${escapeHtml(m.mall)}${idx === 0 ? ' <span class="jdpp-tag">最低</span>' : ""}</div><div class="jdpp-mp">${fmtYuan(m.price)}</div><div class="jdpp-md">${escapeHtml(m.date)}</div></a>`
        )
        .join("")}</div>`
    : "";

  const dealsHtml = deals.length
    ? `<details class="jdpp-det"><summary>🔥 展开查看 ${deals.length} 条精选值友实付攻略</summary><div class="jdpp-dlist">${deals
        .slice(0, 4)
        .map(
          (d) =>
            `<a class="jdpp-deal" href="${escapeHtml(d.url)}"><div class="jdpp-dtop"><b>${escapeHtml(d.priceText)}</b><span>${escapeHtml(d.mall)} · ${escapeHtml(d.date)}</span></div><div class="jdpp-dtt">${escapeHtml(d.title)}</div></a>`
        )
        .join("")}</div></details>`
    : "";

  // 序列化精简曲线点供内嵌 SVG 互动脚本使用
  const chartDataJson = JSON.stringify(pts.map((p) => ({ d: p.d, p: p.p, n: (p.note || "").slice(0, 14) }))).replace(/<\/script/gi, "<\\/script");

  return `<!-- JDPricePro v${VERSION} -->
<style id="jdpp-style">
#jdpp-root{box-sizing:border-box;width:100%;max-width:750px;margin:10px auto 14px;padding:12px;font-family:-apple-system,BlinkMacSystemFont,"PingFang SC","Helvetica Neue",sans-serif;color:#111827;background:#ffffff;border-radius:14px;border:1px solid #eceef2;box-shadow:0 4px 16px rgba(15,23,42,.06);font-size:13px;line-height:1.45;text-align:left;}
#jdpp-root *{box-sizing:border-box;}
.jdpp-hd{display:flex;justify-content:space-between;align-items:center;gap:8px;padding-bottom:9px;border-bottom:1px solid #f1f3f6;}
.jdpp-bdg{display:inline-flex;align-items:center;gap:6px;font-weight:800;font-size:15px;color:${color};}
.jdpp-sub{font-size:11px;color:#64748b;}
.jdpp-vd{margin:9px 0 10px;padding:8px 10px;border-radius:10px;background:#f8fafc;border-left:3px solid ${color};font-size:12.5px;color:#1e293b;font-weight:600;}
.jdpp-ctop{display:flex;justify-content:space-between;align-items:center;margin:6px 0 4px;font-size:11.5px;color:#64748b;}
.jdpp-ctop b{color:#111827;font-size:12.5px;}
.jdpp-tabs{display:flex;gap:4px;}
.jdpp-tb{border:1px solid #e2e8f0;background:#fff;color:#64748b;border-radius:6px;padding:2px 7px;font-size:11px;font-weight:600;}
.jdpp-tb.on{background:${color};border-color:${color};color:#fff;}
.jdpp-chart{width:100%;margin:4px 0 10px;padding:8px 6px 4px;background:#fafbfc;border:1px solid #edf0f4;border-radius:10px;touch-action:pan-y;user-select:none;}
.jdpp-tbl{width:100%;border-collapse:separate;border-spacing:0;border-radius:10px;overflow:hidden;border:1px solid #edf0f4;font-size:12px;margin-bottom:10px;}
.jdpp-tbl th{background:#e11d48;color:#fff;padding:7px 8px;font-weight:700;text-align:left;font-size:11.5px;}
.jdpp-tbl td{padding:7px 8px;border-bottom:1px solid #f1f3f6;font-weight:600;color:#1e293b;}
.jdpp-tbl tr:last-child td{border-bottom:none;}
.jdpp-tbl .jdpp-dt{color:#64748b;font-weight:500;font-size:11.5px;}
.jdpp-tbl .jdpp-pr{font-weight:800;color:#0f172a;}
.jdpp-df.up{color:#e11d48;}
.jdpp-df.down{color:#16a34a;}
.jdpp-df.cur{color:#2563eb;font-size:11px;}
.jdpp-sec-t{display:flex;justify-content:space-between;align-items:center;font-weight:700;font-size:12.5px;margin:8px 0 6px;color:#0f172a;}
.jdpp-mut{font-size:11px;color:#64748b;font-weight:500;}
.jdpp-malls{display:grid;grid-template-columns:repeat(2,1fr);gap:7px;margin-bottom:10px;}
.jdpp-mall{display:block;text-decoration:none;color:inherit;background:#f8fafc;border:1px solid #e2e8f0;border-radius:10px;padding:7px 9px;}
.jdpp-mall.best{background:rgba(22,163,74,.08);border-color:#16a34a;}
.jdpp-mn{font-size:11.5px;font-weight:700;color:#334155;}
.jdpp-tag{background:#16a34a;color:#fff;font-size:10px;padding:1px 5px;border-radius:99px;margin-left:4px;}
.jdpp-mp{font-size:16px;font-weight:800;color:#e11d48;margin-top:2px;}
.jdpp-mall.best .jdpp-mp{color:#16a34a;}
.jdpp-md{font-size:10.5px;color:#64748b;}
.jdpp-det{border:1px solid #edf0f4;border-radius:10px;padding:7px 9px;background:#fafbfc;margin-bottom:8px;}
.jdpp-det summary{font-weight:700;font-size:12px;color:#334155;cursor:pointer;list-style:none;}
.jdpp-dlist{margin-top:7px;}
.jdpp-deal{display:block;text-decoration:none;color:inherit;padding:6px 0;border-top:1px solid #eef0f4;}
.jdpp-dtop{display:flex;justify-content:space-between;font-size:12px;}
.jdpp-dtop b{color:#e11d48;}
.jdpp-dtop span{color:#64748b;font-size:11px;}
.jdpp-dtt{font-size:11.5px;color:#334155;margin-top:2px;}
.jdpp-ft{display:flex;justify-content:space-between;align-items:center;padding-top:6px;border-top:1px solid #f1f3f6;font-size:11px;color:#64748b;}
.jdpp-ft a{color:#2563eb;text-decoration:none;font-weight:700;}
</style>
<div id="jdpp-root">
  <div class="jdpp-hd">
    <div class="jdpp-bdg">${escapeHtml(a.badge || "📊 比价")} ${cur ? fmtYuan(cur) : ""}</div>
    <div class="jdpp-sub">JD Price Pro · ${pts.length}天实付数据</div>
  </div>
  <div class="jdpp-vd">${escapeHtml(a.verdict || "已完成全网同款实付历史分析")}</div>
  ${pts.length >= 2 ? `<div class="jdpp-chart"><div class="jdpp-ctop"><span id="jdpp-tip">滑动查看每日实付价</span><div class="jdpp-tabs"><button type="button" class="jdpp-tb" data-d="30">30天</button><button type="button" class="jdpp-tb" data-d="90">90天</button><button type="button" class="jdpp-tb on" data-d="180">180天</button><button type="button" class="jdpp-tb" data-d="0">全部</button></div></div><svg id="jdpp-svg" viewBox="0 0 340 156" style="width:100%;height:auto;display:block;overflow:visible;"></svg></div>` : ""}
  <table class="jdpp-tbl"><thead><tr><th>价格锚点</th><th>日期</th><th>价格</th><th>差价</th></tr></thead><tbody>${tableHtml}</tbody></table>
  ${mallHtml}
  ${dealsHtml}
  <div class="jdpp-ft"><span>零慢买双轨引擎 · ${escapeHtml((snap.smzdm && snap.smzdm.query) || snap.sku)}</span><a href="${panelUrl}">完整控制台 / 盯盘 →</a></div>
</div>
<script>
(function(){
  var ALL=${chartDataJson};
  var CUR=${cur || "null"};
  var svg=document.getElementById("jdpp-svg");
  if(!svg||!ALL||ALL.length<2)return;
  var tip=document.getElementById("jdpp-tip");
  var btns=document.querySelectorAll("#jdpp-root .jdpp-tb");
  var curPts=ALL,ctx=null;
  function fy(v){return "¥"+(Math.round(v*100)%100===0?Math.round(v):v.toFixed(2).replace(/0$/,""));}
  function draw(days){
    var pts=ALL;
    if(days>0){var cut=new Date(Date.now()-days*86400000).toISOString().slice(0,10);var f=ALL.filter(function(x){return x.d>=cut;});if(f.length>=2)pts=f;}
    curPts=pts;
    var W=340,H=156,pL=40,pR=10,pT=14,pB=22;
    var ps=pts.map(function(x){return x.p;});
    if(CUR)ps.push(CUR);
    var mn=Math.min.apply(null,ps),mx=Math.max.apply(null,ps);
    if(mx-mn<1){mn=Math.max(0,mn-5);mx+=5;}
    var mg=(mx-mn)*0.14,yMin=Math.max(0,mn-mg),yMax=mx+mg;
    var xAt=function(i){return pL+(i/(pts.length-1))*(W-pL-pR);};
    var yAt=function(p){return pT+(1-(p-yMin)/(yMax-yMin))*(H-pT-pB);};
    var minI=0;for(var i=1;i<pts.length;i++)if(pts[i].p<pts[minI].p)minI=i;
    var line=pts.map(function(pt,i){return xAt(i).toFixed(1)+","+yAt(pt.p).toFixed(1);}).join(" ");
    var area="M"+xAt(0).toFixed(1)+","+(H-pB)+" L"+pts.map(function(pt,i){return xAt(i).toFixed(1)+","+yAt(pt.p).toFixed(1);}).join(" L")+" L"+xAt(pts.length-1).toFixed(1)+","+(H-pB)+" Z";
    var g="";
    [yMax,(yMax+yMin)/2,yMin].forEach(function(v){var y=yAt(v).toFixed(1);g+='<line x1="'+pL+'" y1="'+y+'" x2="'+(W-pR)+'" y2="'+y+'" stroke="#e5e7eb" stroke-dasharray="3,3" stroke-width="1"/><text x="'+(pL-4)+'" y="'+(+y+3)+'" text-anchor="end" font-size="9" fill="#64748b">'+Math.round(v)+'</text>';});
    var curLine=CUR?'<line x1="'+pL+'" y1="'+yAt(CUR).toFixed(1)+'" x2="'+(W-pR)+'" y2="'+yAt(CUR).toFixed(1)+'" stroke="#e11d48" stroke-dasharray="4,3" stroke-width="1.2"/>':"";
    svg.innerHTML='<defs><linearGradient id="jdppG" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="#16a34a" stop-opacity=".25"/><stop offset="100%" stop-color="#16a34a" stop-opacity="0"/></linearGradient></defs>'+g+'<path d="'+area+'" fill="url(#jdppG)"/><polyline fill="none" stroke="#16a34a" stroke-width="2" stroke-linejoin="round" points="'+line+'"/>'+curLine+'<circle cx="'+xAt(minI).toFixed(1)+'" cy="'+yAt(pts[minI].p).toFixed(1)+'" r="4" fill="#e11d48" stroke="#fff" stroke-width="1.4"/><line id="jdpp-cl" x1="0" y1="'+pT+'" x2="0" y2="'+(H-pB)+'" stroke="#2563eb" stroke-width="1.2" style="display:none"/><circle id="jdpp-cd" cx="0" cy="0" r="4.2" fill="#2563eb" stroke="#fff" stroke-width="1.4" style="display:none"/><text x="'+pL+'" y="'+(H-5)+'" font-size="9" fill="#64748b">'+pts[0].d.slice(2)+'</text><text x="'+(W-pR)+'" y="'+(H-5)+'" text-anchor="end" font-size="9" fill="#64748b">'+pts[pts.length-1].d.slice(2)+'</text>';
    tip.innerHTML="最低 <b>"+fy(pts[minI].p)+"</b> ("+pts[minI].d.slice(2)+")";
    ctx={W:W,pL:pL,pR:pR,xAt:xAt,yAt:yAt,pts:pts};
  }
  function pick(cx){
    if(!ctx)return;
    var r=svg.getBoundingClientRect(),rx=((cx-r.left)/r.width)*ctx.W;
    var t=Math.max(0,Math.min(1,(rx-ctx.pL)/(ctx.W-ctx.pL-ctx.pR)));
    var i=Math.round(t*(ctx.pts.length-1)),pt=ctx.pts[i];
    if(!pt)return;
    var cl=document.getElementById("jdpp-cl"),cd=document.getElementById("jdpp-cd");
    var x=ctx.xAt(i),y=ctx.yAt(pt.p);
    cl.setAttribute("x1",x);cl.setAttribute("x2",x);cl.style.display="";
    cd.setAttribute("cx",x);cd.setAttribute("cy",y);cd.style.display="";
    tip.innerHTML=pt.d.slice(2)+(pt.n?" · "+pt.n:"")+" <b>"+fy(pt.p)+"</b>";
  }
  btns.forEach(function(b){b.addEventListener("click",function(){btns.forEach(function(x){x.classList.remove("on");});b.classList.add("on");draw(Number(b.getAttribute("data-d")));});});
  svg.addEventListener("pointerdown",function(e){pick(e.clientX);});
  svg.addEventListener("touchmove",function(e){if(e.touches&&e.touches[0])pick(e.touches[0].clientX);},{passive:true});
  draw(180);
})();
</script>`;
}

function injectGraphextHtml(html, snap) {
  if (!html || typeof html !== "string") return null;
  const widget = renderGraphextWidget(snap);
  if (/<body[^>]*>/i.test(html)) {
    return html.replace(/<body[^>]*>/i, (m) => m + "\n" + widget);
  }
  return widget + html;
}

// H5 商详页（item.m.jd.com/product/{sku}.html）原生悬浮内嵌卡片注入（零通知）
function injectH5PriceCard(html, snap) {
  if (!html || typeof html !== "string" || !/<\/body>/i.test(html)) return null;
  const a = snap.analysis || {};
  const st = a.stats || {};
  const mc = (snap.smzdm && snap.smzdm.mallCompare) || [];
  const color = gradeColor(a.grade);
  const panelUrl = `${PANEL_BASE}/panel?sku=${snap.sku}`;

  const chips = [];
  if (st.allMin) chips.push(`史低 <b>${fmtYuan(st.allMin.p)}</b>`);
  if (st.d90Min) chips.push(`90天 <b>${fmtYuan(st.d90Min.p)}</b>`);
  if (st.p618) chips.push(`618 <b>${fmtYuan(st.p618.p)}</b>`);
  if (st.p1111) chips.push(`双11 <b>${fmtYuan(st.p1111.p)}</b>`);
  if (mc[0]) chips.push(`全网低 <b>${escapeHtml(mc[0].mall)}${fmtYuan(mc[0].price)}</b>`);

  const snippet = `<div id="jdpp-inline-card" style="position:fixed;left:10px;right:10px;bottom:64px;z-index:2147483640;background:rgba(255,255,255,.97);color:#0f172a;border:1px solid #e2e8f0;border-left:4px solid ${color};border-radius:14px;padding:10px 12px;box-shadow:0 8px 26px rgba(15,23,42,.18);font-family:-apple-system,PingFang SC,sans-serif;font-size:12px;line-height:1.45;">
<div style="display:flex;justify-content:space-between;align-items:center;gap:8px;">
  <strong style="color:${color};font-size:13px;">${escapeHtml(a.badge || "比价")} · ${fmtYuan(snap.currentPrice)}</strong>
  <div style="display:flex;gap:8px;align-items:center;">
    <a href="${panelUrl}" style="background:${color};color:#fff;text-decoration:none;padding:3px 9px;border-radius:99px;font-weight:700;font-size:11px;">走势图与比价 →</a>
    <span onclick="this.closest('#jdpp-inline-card').remove()" style="color:#94a3b8;font-size:16px;padding:0 4px;cursor:pointer;">×</span>
  </div>
</div>
<div style="margin-top:4px;color:#334155;">${escapeHtml(a.verdict || "")}</div>
${chips.length ? `<div style="margin-top:5px;display:flex;flex-wrap:wrap;gap:6px;color:#475569;">${chips.map((c) => `<span style="background:#f1f5f9;padding:2px 7px;border-radius:6px;">${c}</span>`).join("")}</div>` : ""}
</div>`;

  return html.replace(/<\/body>/i, snippet + "</body>");
}

// ======================== 模块 6：Cron 定时降价盯盘 ========================

async function runCronWatch() {
  const watchList = $.readJSON(KEYS.WATCH, []);
  if (!Array.isArray(watchList) || !watchList.length) {
    logDiag("CRON", "盯盘列表为空，跳过巡检");
    return;
  }
  const cfg = getCfg();
  const alerts = [], updated = [];
  for (let i = 0; i < watchList.length; i++) {
    if (i > 0) await new Promise((r) => setTimeout(r, 1200 + Math.floor(Math.random() * 600)));
    const w = Object.assign({}, watchList[i]);
    try {
      const h5 = await fetchJdH5Product(w.sku, 4500);
      if (h5 && h5.price) {
        const oldPrice = toPrice(w.lastPrice) || toPrice(w.basePrice);
        const cur = h5.price;
        w.lastPrice = cur;
        w.checkedAt = Date.now();
        if (h5.title) w.title = h5.title;
        if (h5.image) w.image = h5.image;
        const prevMin = toPrice(w.minPrice) || cur;
        const isNewMin = cur < prevMin;
        w.minPrice = Math.min(prevMin, cur);

        const snap = $.readJSON(KEYS.ITEM_PREFIX + w.sku, null) || { sku: w.sku, title: w.title, image: w.image, currentPrice: cur, localPoints: [] };
        snap.currentPrice = cur;
        if (w.title) snap.title = w.title;
        if (w.image) snap.image = w.image;
        updateLocalHistoryPoint(snap, cur);
        const histPts = (snap.external && snap.external.points) || [];
        snap.analysis = analyzePrices(cur, histPts, snap.localPoints, (snap.smzdm && snap.smzdm.mallCompare) || []);
        snap.updatedAt = Date.now();
        saveItemSnapshot(w.sku, snap);

        const targetHit = w.targetPrice && cur <= w.targetPrice;
        const dropPct = oldPrice ? ((oldPrice - cur) / oldPrice) * 100 : 0;
        if (targetHit || isNewMin || dropPct >= (cfg.watchDropPct || 3)) {
          w.lastAlertAt = Date.now();
          alerts.push({
            sku: w.sku, title: w.title || "SKU " + w.sku, image: w.image || "", cur,
            reason: targetHit ? `🎯 击穿目标价 ${fmtYuan(w.targetPrice)}` : isNewMin ? `🔥 刷新盯盘新低（原${fmtYuan(prevMin)}）` : `📉 降幅 ${dropPct.toFixed(1)}%（原${fmtYuan(oldPrice)}）`,
          });
        }
      }
    } catch (e) {
      logDiag("CRON", "巡检失败 " + w.sku, e.message);
    }
    updated.push(w);
  }
  $.write(updated, KEYS.WATCH);
  logDiag("CRON", `巡检完成 ${updated.length} 件，触发提醒 ${alerts.length} 件`);

  if (alerts.length === 1) {
    const a = alerts[0];
    $.notify(`🔔 京东降价提醒 · ${fmtYuan(a.cur)}`, a.title.slice(0, 36), `${a.reason}\n当前价 ${fmtYuan(a.cur)} | 点此直达走势图`, { openUrl: `${PANEL_BASE}/panel?sku=${a.sku}`, mediaUrl: a.image || undefined });
  } else if (alerts.length > 1) {
    $.notify(`🔔 京东降价提醒 (${alerts.length} 件达标)`, "点击打开盯盘清单", alerts.slice(0, 6).map((a) => `• ${fmtYuan(a.cur)} ${a.reason} | ${a.title.slice(0, 18)}`).join("\n"), { openUrl: `${PANEL_BASE}/panel#watch`, mediaUrl: alerts[0].image || undefined });
  }
}

// ======================== 主入口分发 ========================

async function main() {
  const isReq = typeof $request !== "undefined" && typeof $response === "undefined";
  const isResp = typeof $response !== "undefined";

  if (!isReq && !isResp) {
    await runCronWatch();
    return $done();
  }

  const url = ($request && $request.url) || "";

  if (isReq) {
    if (/^https:\/\/tool\.manmanbuy\.com\/api\.ashx/i.test(url)) {
      captureMmbWebCred($request.headers || {});
      return $done({});
    }
    if (/^https?:\/\/(?:api\.m\.jd\.com|color\.jkcsjd\.com)/i.test(url)) {
      captureJdRequestMeta(url, $request.body || "");
      return $done({});
    }
    return $done({});
  }

  const bodyStr = ($response && $response.body) || "";

  if (/[?&]functionId=(?:serverConfig|basicConfig)(?:&|$)/i.test(url)) {
    const patched = stripJdNetworkOptimizations(url, bodyStr);
    if (patched) {
      logDiag("NET", "已剥离京东 HTTPDNS/QUIC 配置");
      return $done({ body: patched });
    }
    return $done({});
  }

  if (/[?&]functionId=mGetsByColor(?:&|$)/i.test(url)) {
    cacheBatchPrices(bodyStr);
    return $done({});
  }

  const cfg = getCfg();
  let product = null;
  const h5Match = url.match(/^https?:\/\/item\.m\.jd\.com\/product\/(\d{6,16})\.html/i);
  const graphMatch = url.match(/^https?:\/\/in\.m\.jd\.com\/product\/graphext\/(\d{6,16})\.html/i);
  const jdApiMatch = /^https?:\/\/(?:api\.m\.jd\.com|color\.jkcsjd\.com)/i.test(url);

  if (h5Match) {
    product = parseJdH5Html(bodyStr, h5Match[1]) || { sku: h5Match[1], title: "", price: null, image: "", source: "京东H5" };
  } else if (graphMatch) {
    const sku = graphMatch[1];
    const meta = getMetaCache(sku);
    product = {
      sku,
      title: (meta && meta.title) || "",
      price: (meta && meta.price) || getCachedBatchPrice(sku),
      image: (meta && meta.image) || "",
      source: (meta && meta.source) || "京东商详图文",
    };
  } else if (jdApiMatch) {
    const fnMatch = url.match(/[?&]functionId=([^&]+)/i);
    const fn = fnMatch ? safeDecode(fnMatch[1]) : "";
    if (!/(?:wareBusiness|lite_wareBusiness|pingou_item|pc_detailpage_wareBusiness)/i.test(fn)) return $done({});
    product = parseJdAppDetail(bodyStr, extractSkuFromText(url) || getRecentRequestSku(fn));
    if (product && product.sku) saveMetaCache(product);
  }

  if (!product || !product.sku) return $done({});

  // 纯商详内嵌模式绝不能因防抖跳过响应体改写（重进商详/切换规格必须秒读缓存继续内嵌！）
  const isInlinePage = Boolean(cfg.inject && (graphMatch || product.rawObj || h5Match));
  if (!isInlinePage && shouldDebounce(product.sku, cfg.debounceSec)) return $done({});

  logDiag("HIT", `命中商详 ${product.sku}`, `${product.source || ""} 价=${product.price || "待补"}`);
  const snap = await queryFullProductPrice(product, { budgetMs: isInlinePage ? 5200 : 7500 });

  // 仅当用户主动开启通知时才推送（默认关闭，纯页面内嵌零打扰）
  if (cfg.notify && !shouldDebounce("notify:" + product.sku, cfg.debounceSec || 45)) {
    const n = buildNotificationPayload(snap);
    $.notify(n.title, n.sub, n.body, n.attach);
  }

  // 1. 京东 App 商详内嵌图文页 (in.m.jd.com/product/graphext/{sku}.html) — 完整 SVG 折线图 + 价格表 + 全网比价
  if (cfg.inject && graphMatch) {
    const injectedGraph = injectGraphextHtml(bodyStr, snap);
    if (injectedGraph) {
      logDiag("INJECT", `已内嵌京东商详图文折线图 ${product.sku}`, `${snap.analysis.badge} · ${snap.analysis.pointCount}天`);
      return $done({ body: injectedGraph });
    }
  }

  // 2. 京东 App 首屏商详 JSON (wareBusiness) — 同步内嵌标题下方 bpAdword 摘要
  if (cfg.inject && product.rawObj) {
    const injected = trySafeInjectFloors(product.rawObj, snap);
    if (injected) {
      logDiag("INJECT", `已内嵌京东App商详首屏 ${product.sku}`, `${snap.analysis.badge} · ${snap.analysis.pointCount}天`);
      return $done({ body: injected });
    }
  }

  // 3. 京东 H5 商详页原生卡片内嵌
  if (cfg.inject && h5Match) {
    const injectedHtml = injectH5PriceCard(bodyStr, snap);
    if (injectedHtml) {
      logDiag("INJECT", `已内嵌京东H5商详 ${product.sku}`, snap.analysis.badge);
      return $done({ body: injectedHtml });
    }
  }

  return $done({});
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = {
    VERSION,
    DEFAULT_CFG,
    md5,
    buildMmbWebToken,
    parseTrendPoints,
    buildSearchQueries,
    filterAndAlignRows,
    fetchSmzdmDualEngine,
    parseJdH5Html,
    parseJdAppDetail,
    stripJdNetworkOptimizations,
    analyzePrices,
    detectInflation,
    extractSkuFromText,
    buildEmbeddedBoardText,
    trySafeInjectFloors,
    renderGraphextWidget,
    injectGraphextHtml,
    injectH5PriceCard,
    buildNotificationPayload,
    queryFullProductPrice,
    fetchJdH5Product,
    runCronWatch,
    main,
  };
} else {
  main().catch((e) => {
    logDiag("ERR", "主流程异常", e && e.message ? e.message : String(e));
    $done({});
  });
}
