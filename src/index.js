import { buildSearchUrl, parseResult, InputError, YAHOO_ORIGIN } from './yahoo.js';
import { parseCoords, findNearest, findAddress, findStation } from './nearest.js';
import { lookupTimetable } from './timetable.js';
import { parseTrainPage } from './train.js';
import { SUGGEST_SOURCES, PROBE_SOURCES, parseSuggest, probePage } from './suggest.js';
import { handleHibiAuth } from './hibiauth.js';
import { parsePoint, findRoad } from './road.js';
import { handleHibiPush, HibiPush } from './push.js';

export { HibiPush };

const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15';

function json(body, status = 200, extra = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', ...extra },
  });
}

async function handleSearch(request, env, ctx) {
  const params = new URL(request.url).searchParams;
  let yahooUrl;
  try {
    // UPSTREAM はテスト用。本番では Yahoo!乗換案内に固定
    yahooUrl = buildSearchUrl(params, env.UPSTREAM || YAHOO_ORIGIN);
  } catch (e) {
    if (e instanceof InputError) return json({ error: e.message }, 400);
    throw e;
  }
  const publicUrl = buildSearchUrl(params, YAHOO_ORIGIN);

  // 同じ条件の検索は 1 分間キャッシュして Yahoo への負荷を減らす
  const cache = caches.default;
  const cacheKey = new Request(yahooUrl);
  const cached = await cache.match(cacheKey);
  if (cached) return cached;

  let res;
  try {
    res = await fetch(yahooUrl, {
      headers: { 'user-agent': UA, 'accept-language': 'ja' },
    });
  } catch (e) {
    return json({ error: 'Yahoo!乗換案内に接続できませんでした', yahooUrl: publicUrl }, 502);
  }
  if (!res.ok) {
    return json({ error: `Yahoo!乗換案内がエラーを返しました（${res.status}）`, yahooUrl: publicUrl }, 502);
  }

  let parsed;
  try {
    parsed = parseResult(await res.text());
  } catch (e) {
    return json({ error: 'Yahoo!乗換案内の結果を読み取れませんでした', yahooUrl: publicUrl }, 502);
  }
  const { routes, total, alt } = parsed;
  const body = routes.length
    ? { routes, total: total || routes.length, yahooUrl: publicUrl }
    : { routes, yahooUrl: publicUrl, error: '経路が見つかりませんでした。駅名を確認するか、Yahoo で直接開いてください' };
  if (alt) body.alt = alt;
  // 見つからなかったとき（Yahoo の混雑ページなどもここに来る）は、引っ張って更新ですぐ調べ直せるようにブラウザにも残さない
  const out = json(body, 200, { 'cache-control': routes.length ? 'public, max-age=60' : 'no-store' });
  if (routes.length) ctx.waitUntil(cache.put(cacheKey, out.clone()));
  return out;
}

// 駅名・バス停名の入力候補（?q=則武 → 則武本郷/岐阜バス など）。debug=1 でページの読み取り状況も返す
async function handleSuggest(request, env, ctx) {
  const p = new URL(request.url).searchParams;
  const q = (p.get('q') || '').normalize('NFKC').trim();
  const debug = p.get('debug') === '1';
  if (!q) return json({ items: [] });
  if (q.length > 30) return json({ error: '長すぎます', items: [] }, 400);

  const cache = caches.default;
  const cacheKey = new Request(`https://cache.norikae/suggest-v3?${new URLSearchParams({ q })}`);
  if (!debug) {
    const cached = await cache.match(cacheKey);
    if (cached) return cached;
  }
  const fetchText = async (path) => {
    try {
      const res = await fetch((env.UPSTREAM || YAHOO_ORIGIN) + path, {
        headers: { 'user-agent': UA, 'accept-language': 'ja' },
        cf: { cacheTtl: 86400, cacheEverything: true },
      });
      return { path, status: res.status, html: res.ok ? await res.text() : '' };
    } catch (e) {
      return { path, status: -1, html: '' };
    }
  };
  const pages = await Promise.all((debug ? PROBE_SOURCES : SUGGEST_SOURCES).map((f) => fetchText(f(q))));
  if (debug) {
    return json({
      q,
      pages: pages.map((pg) => ({ path: decodeURIComponent(pg.path), status: pg.status, length: pg.html.length, ...probePage(pg.html, q), items: parseSuggest(pg.html, q).map((c) => c.value) })),
    });
  }
  const seen = new Set();
  const items = pages.flatMap((pg) => parseSuggest(pg.html, q))
    .filter((c) => (seen.has(c.value) ? false : seen.add(c.value)))
    .sort((a, b) => (a.name.startsWith(q) ? 0 : 1) - (b.name.startsWith(q) ? 0 : 1))
    .slice(0, 12);
  const html = pages.some((pg) => pg.html);
  const out = json({ items }, 200, { 'cache-control': !html ? 'no-store' : `public, max-age=${items.length ? 86400 : 600}` });
  if (html) ctx.waitUntil(cache.put(cacheKey, out.clone()));
  return out;
}

// 現在地の住所と最寄り駅
async function handleNearest(request) {
  const coords = parseCoords(new URL(request.url).searchParams);
  if (!coords) return json({ error: '位置情報の値が正しくありません' }, 400);
  const [stations, address] = await Promise.allSettled([findNearest(coords), findAddress(coords)]);
  const body = {
    address: address.status === 'fulfilled' ? address.value : '',
    stations: stations.status === 'fulfilled' ? stations.value : [],
  };
  if (!body.address && !body.stations.length) {
    return json({ ...body, error: '現在地の住所・最寄り駅を取得できませんでした' }, 502);
  }
  return json(body);
}

// 2地点の間の道（ひび手帳・move の MOVE で、記録が少ない日の線を道に沿わせるため）
async function handleRoad(request) {
  const p = new URL(request.url).searchParams, a = parsePoint(p.get('from')), b = parsePoint(p.get('to')), mode = p.get('mode') || 'foot';
  if (!a || !b || !['foot', 'bike', 'car'].includes(mode)) return json({ error: '値が正しくありません' }, 400);
  try {
    const r = await findRoad(mode, a, b);
    return json(r || { coords: [], distance: 0 }, 200, { 'cache-control': 'public, max-age=2592000' });
  } catch { return json({ error: '道を調べられませんでした' }, 502); }
}

// 駅名から駅の場所（ひび手帳の MOVE で、予定に入れた電車の区間を描くため）。駅の場所は変わらないので1日キャッシュ
async function handleStation(request) {
  const name = new URL(request.url).searchParams.get('name') || '';
  if (!name.trim()) return json({ error: '駅名がありません' }, 400);
  try { return json({ stations: await findStation(name) }, 200, { 'cache-control': 'public, max-age=86400' }); }
  catch { return json({ stations: [], error: '駅の場所を取得できませんでした' }, 502); }
}

// 駅の時刻表（前後のダイヤで全部の電車を出すため）
async function handleTimetable(request, env, ctx) {
  const p = new URL(request.url).searchParams;
  const code = p.get('code') || '';
  const date = p.get('date') || '';
  const time = p.get('time') || '';
  if (!/^\d{3,8}$/.test(code) || !/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^\d{2}:\d{2}$/.test(time)) {
    return json({ error: 'パラメータが正しくありません' }, 400);
  }
  const line = (p.get('line') || '').slice(0, 60);
  const destination = (p.get('dest') || '').slice(0, 40);

  const cache = caches.default;
  const cacheKey = new Request(`https://cache.norikae/timetable-v2?${new URLSearchParams({ code, date, time, line, destination })}`);
  const cached = await cache.match(cacheKey);
  if (cached) return cached;

  const fetchPage = async (path) => {
    const res = await fetch((env.UPSTREAM || YAHOO_ORIGIN) + path, {
      headers: { 'user-agent': UA, 'accept-language': 'ja' },
      cf: { cacheTtl: 3600, cacheEverything: true },
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.text();
  };
  let result;
  try {
    result = await lookupTimetable({ code, date, time, line, destination }, fetchPage);
  } catch (e) {
    return json({ error: '時刻表を取得できませんでした' }, 502);
  }
  if (!result) return json({ error: 'この駅の時刻表は見つかりませんでした' }, 404);
  // 方面のページが 1 つでも読めなかったときは、反対方面の電車を選んでしまうおそれがあるので使わない
  if (result.failed) return json({ error: '時刻表を取得できませんでした' }, 502);
  const out = json(result, 200, { 'cache-control': 'public, max-age=3600' });
  ctx.waitUntil(cache.put(cacheKey, out.clone()));
  return out;
}

// 列車ごとの停車駅と時刻（前後のダイヤで、その電車を使う経路を作るため）
async function handleTrain(request, env, ctx) {
  const p = new URL(request.url).searchParams;
  const ids = ['code', 'group', 'train', 'hh', 'mm'].map((k) => p.get(k) || '');
  const kind = p.get('kind') || '';
  if (!ids.every((v) => /^\d{1,9}$/.test(v)) || !/^\d{0,2}$/.test(kind)) return json({ error: 'パラメータが正しくありません' }, 400);
  const [code, group, train, hh, mm] = ids;
  // kind（平日・土曜・休日）が分からないときは付けない
  const path = `/timetable/${code}/${group}/${train}?${kind ? `kind=${kind}&` : ''}hh=${Number(hh)}&mm=${Number(mm)}`;

  const cache = caches.default;
  const cacheKey = new Request(`https://cache.norikae/train${path}`);
  const cached = await cache.match(cacheKey);
  if (cached) return cached;

  let html;
  try {
    const res = await fetch((env.UPSTREAM || YAHOO_ORIGIN) + path, {
      headers: { 'user-agent': UA, 'accept-language': 'ja' },
    });
    if (!res.ok) return json({ error: `列車の情報を取得できませんでした（${res.status}）` }, 502);
    html = await res.text();
  } catch (e) {
    return json({ error: '列車の情報を取得できませんでした' }, 502);
  }
  const { stops, outline } = parseTrainPage(html);
  if (!stops.length) return json({ error: 'この電車の停車駅を読み取れませんでした', path, outline }, 422);
  const out = json({ stops }, 200, { 'cache-control': 'public, max-age=3600' });
  ctx.waitUntil(cache.put(cacheKey, out.clone()));
  return out;
}

// ひび手帳（GitHub Pages）から経路検索・時刻表の API を直接呼べるようにする（出発時刻のお知らせ・別の電車用）
// capacitor://localhost = ひび手帳の iOS アプリ版（Capacitor）
// github.io はほかの人も使う場所なので、ひび手帳の住所だけに決めておく
const HIBI_ORIGIN = /^https:\/\/weakestandstrongest-sketch\.github\.io$|^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$|^capacitor:\/\/localhost$/;
function withCors(response, origin) {
  const res = new Response(response.body, response);
  // 許可しない呼び出し元への応答がキャッシュされて、ひび手帳に渡ってしまわないように常に Vary を付ける
  res.headers.append('vary', 'Origin');
  if (origin && HIBI_ORIGIN.test(origin)) res.headers.set('access-control-allow-origin', origin);
  return res;
}
// どの応答にも付ける：種類のすり替えを防ぐ・住所をよそへ渡さない
function guard(res) {
  const out = new Response(res.body, res);
  out.headers.set('x-content-type-options', 'nosniff');
  if (!out.headers.has('referrer-policy')) out.headers.set('referrer-policy', 'strict-origin-when-cross-origin');
  return out;
}

export default {
  async fetch(request, env, ctx) { return guard(await route(request, env, ctx)); },
};
async function route(request, env, ctx) {
  const url = new URL(request.url);
  if (url.pathname === '/api/search') return withCors(await handleSearch(request, env, ctx), request.headers.get('origin'));
  if (url.pathname === '/api/suggest') return handleSuggest(request, env, ctx);
  if (url.pathname === '/api/nearest') return handleNearest(request);
  // ひび手帳の「別の電車」も、前後のダイヤと同じく駅の時刻表から電車を出す
  if (url.pathname === '/api/timetable') return withCors(await handleTimetable(request, env, ctx), request.headers.get('origin'));
  if (url.pathname === '/api/train') return withCors(await handleTrain(request, env, ctx), request.headers.get('origin'));
  if (url.pathname === '/api/road') return withCors(await handleRoad(request), request.headers.get('origin'));
  if (url.pathname === '/api/station') return withCors(await handleStation(request), request.headers.get('origin'));
  if (url.pathname === '/api/health') return json({ ok: true });
  // ひび手帳の「Googleドライブに自動保存」のログイン
  if (url.pathname.startsWith('/hibi-auth/')) return handleHibiAuth(request, env);
  // ひび手帳の通知（時刻だけを預かって、その時刻に Push を送る）
  if (url.pathname.startsWith('/hibi-push/')) return handleHibiPush(request, env);
  // それ以外は public/ の静的ファイル
  return env.ASSETS ? env.ASSETS.fetch(request) : new Response('Not found', { status: 404 });
}
