const BASE = 'https://es.mangacrab.org';
const API = `${BASE}/api/mv`;
const CLIENT_PATTERNS = [
  /"x-mv-client":\s*[`"']([A-Za-z0-9_-]+)[`"']/,
  /["'`]?x-mv-client["'`]?\s*[:=]\s*[`"']([A-Za-z0-9_-]{8,})[`"']/i,
];
const KEY_RE = /["'`](x-[a-z0-9]+(?:-[a-z0-9]+)+)["'`]\s*:\s*(?:[`"']([A-Za-z0-9_.+\/=-]{8,})[`"'])?/gi;
const SKIP_HEADER = /umami|goog|firebase|requested|forwarded|csrf|amz|vercel/i;
const PAGE_SIZE = 24;
const MAX_SCRIPTS = 90;
const MAX_EXTRA = 40;
let pendingClient = null;

async function get(manager, url, headers) {
  return manager.schedule(App.createRequest({ url, method: 'GET', headers }));
}

function apiHeaders(extra) {
  return {
    Accept: '*/*',
    'Accept-Language': 'es-ES,es;q=0.9',
    Referer: `${BASE}/`,
    'Sec-Fetch-Dest': 'empty',
    'Sec-Fetch-Mode': 'cors',
    'Sec-Fetch-Site': 'same-origin',
    ...extra,
  };
}

function resolveUrl(base, ref) {
  const clean = String(ref || '').trim().split('#')[0];
  if (!clean) return undefined;
  if (/^https?:\/\//i.test(clean)) return clean;
  if (clean.startsWith('//')) return `https:${clean}`;
  const origin = base.match(/^https?:\/\/[^/]+/)[0];
  if (clean.startsWith('/')) return origin + clean;
  const dir = base.split(/[?#]/)[0].replace(/[^/]*$/, '');
  const out = [];
  for (const part of (dir.slice(origin.length) + clean).split('/')) {
    if (part === '..') out.pop();
    else if (part !== '.' && part !== '') out.push(part);
  }
  return `${origin}/${out.join('/')}`;
}

function clientIn(text) {
  for (const pattern of CLIENT_PATTERNS) {
    const found = pattern.exec(text);
    if (found) return { name: 'x-mv-client', value: found[1] };
  }
  return undefined;
}

function scanHeaders(body, stats) {
  KEY_RE.lastIndex = 0;
  let found;
  while ((found = KEY_RE.exec(body))) {
    const name = found[1].toLowerCase();
    if (name === 'x-mv-client' || SKIP_HEADER.test(name)) continue;
    stats.names.add(name);
    if (stats.snips.length < 2 && !stats.snipNames.has(name)) {
      stats.snipNames.add(name);
      stats.snips.push(body.slice(Math.max(0, found.index - 80), found.index + 200).replace(/\s+/g, ' '));
    }
    const value = found[2];
    if (value && stats.cands.length < 8 && !stats.cands.some((c) => c.name === name && c.value === value)) {
      stats.cands.push({ name, value });
    }
  }
}

const SCRIPT_HEADERS = {
  Accept: '*/*',
  'Accept-Language': 'es-ES,es;q=0.9',
  Referer: `${BASE}/`,
  'Sec-Fetch-Dest': 'script',
  'Sec-Fetch-Mode': 'cors',
  'Sec-Fetch-Site': 'same-origin',
};

async function readScripts(manager, urls, stats, collect) {
  let client;
  let index = 0;
  const worker = async () => {
    while (!client && index < urls.length) {
      const url = urls[index++];
      try {
        const res = await get(manager, url, SCRIPT_HEADERS);
        stats.codes[res.status] = (stats.codes[res.status] || 0) + 1;
        if (res.status !== 200) continue;
        const body = String(res.data || '');
        if (body.trim().startsWith('<')) {
          stats.html += 1;
          continue;
        }
        stats.read += 1;
        const found = clientIn(body);
        if (found) {
          client = found;
          return;
        }
        scanHeaders(body, stats);
        if (collect) {
          const refs = [];
          body.replace(/["'`](\.\/[A-Za-z0-9_.-]+\.js)["'`]/g, (all, ref) => refs.push(resolveUrl(url, ref)));
          body.replace(/["'`](assets\/[A-Za-z0-9_.\/-]+\.js)["'`]/g, (all, ref) => refs.push(resolveUrl(`${BASE}/`, ref)));
          for (const next of refs) {
            if (next && !stats.seen.has(next)) {
              stats.seen.add(next);
              stats.extra.push(next);
            }
          }
        }
      } catch (error) {
        if (error && (error.kind === 'challenge' || error.kind === 'blocked')) throw error;
        stats.errors += 1;
        stats.lastError = String((error && error.message) || error).slice(0, 60);
      }
    }
  };
  await Promise.all([worker(), worker(), worker()]);
  return client;
}

async function tryHeader(manager, name, value) {
  try {
    const res = await get(manager, `${API}/mangas/filters`, apiHeaders({ [name]: value }));
    if (res.status !== 200) return res.status;
    JSON.parse(res.data);
    return 200;
  } catch (error) {
    if (error && (error.kind === 'challenge' || error.kind === 'blocked')) throw error;
    return 'err';
  }
}

async function findClient(manager) {
  const home = await get(manager, `${BASE}/`, {
    Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
    'Accept-Language': 'es-ES,es;q=0.9',
    'Upgrade-Insecure-Requests': '1',
    'Sec-Fetch-Dest': 'document',
    'Sec-Fetch-Mode': 'navigate',
    'Sec-Fetch-Site': 'none',
    'Sec-Fetch-User': '?1',
  });
  if (home.status !== 200) throw new Error(`MangaCrab: la portada respondió HTTP ${home.status}`);

  const html = String(home.data || '');
  const inline = clientIn(html);
  if (inline) return inline;

  const $ = cheerio.load(html);
  const seen = new Set();
  const urls = [];
  const add = (ref) => {
    const url = resolveUrl(`${BASE}/`, ref);
    if (url && !seen.has(url)) {
      seen.add(url);
      urls.push(url);
    }
  };
  $('link[rel=modulepreload]').each((i, el) => add($(el).attr('href')));
  $('script[src]').each((i, el) => add($(el).attr('src')));
  $('link[href]').each((i, el) => {
    const href = $(el).attr('href') || '';
    if (/\.m?js(?:\?|$)/i.test(href)) add(href);
  });

  const stats = {
    codes: {}, html: 0, read: 0, errors: 0, lastError: '', extra: [], seen,
    names: new Set(), snips: [], snipNames: new Set(), cands: [],
  };
  const first = urls.slice(0, MAX_SCRIPTS);
  let client = await readScripts(manager, first, stats, true);
  if (!client && stats.extra.length) {
    client = await readScripts(manager, stats.extra.slice(0, MAX_EXTRA), stats, false);
  }
  if (client) return client;

  const tried = [];
  for (const cand of stats.cands) {
    const status = await tryHeader(manager, cand.name, cand.value);
    tried.push(`${cand.name}=${status}`);
    if (status === 200) return cand;
  }

  const title = ($('title').first().text() || '').trim().slice(0, 40);
  let probe = 'sin datos';
  try {
    const test = await get(manager, `${API}/mangas/filters`, apiHeaders({}));
    probe = `HTTP ${test.status} ${String(test.data || '').replace(/\s+/g, ' ').slice(0, 170)}`;
  } catch (error) {
    probe = `error ${String((error && error.message) || error).slice(0, 50)}`;
  }
  throw new Error(
    `MangaCrab [v4]: no apareció el cliente | portada ${html.length} "${title}" | ` +
      `scripts leídos ${stats.read}, HTTP ${JSON.stringify(stats.codes)}, fallos ${stats.errors}${stats.lastError ? ` (${stats.lastError})` : ''} | ` +
      `headers x-: ${[...stats.names].join(', ') || 'ninguno'} | ` +
      `probados: ${tried.join(', ') || 'ninguno'} | ` +
      `código: ${stats.snips.join(' ## ') || 'ninguno'} | ` +
      `API sin cliente: ${probe}`,
  );
}

async function getClient(manager, expired) {
  const state = App.createSourceStateManager();
  let saved;
  try {
    saved = JSON.parse((await state.retrieve('mvClient2')) || 'null');
  } catch (error) {
    saved = null;
  }
  if (saved && saved.name && saved.value && saved.value !== expired) return saved;
  if (!pendingClient) {
    pendingClient = findClient(manager)
      .then(async (client) => {
        await state.store('mvClient2', JSON.stringify(client));
        return client;
      })
      .finally(() => {
        pendingClient = null;
      });
  }
  return pendingClient;
}

async function api(manager, path) {
  const send = (client) => get(manager, `${API}${path}`, apiHeaders({ [client.name]: client.value }));
  let client = await getClient(manager);
  let response = await send(client);
  if (response.status === 403) {
    client = await getClient(manager, client.value);
    response = await send(client);
  }
  if (response.status < 200 || response.status >= 300) {
    throw new Error(`MangaCrab [v4]: HTTP ${response.status} en ${path}`);
  }
  if (response.data.trim().startsWith('<')) throw new Error('MangaCrab devolvió una página en vez de datos (posible bloqueo de Cloudflare)');
  return JSON.parse(response.data);
}

const qs = (params) => Object.keys(params)
  .filter((key) => params[key] !== undefined && params[key] !== '')
  .map((key) => `${key}=${encodeURIComponent(String(params[key]))}`)
  .join('&');

const absolute = (url) => {
  if (!url) return undefined;
  if (/^https?:\/\//.test(url)) return url;
  if (url.startsWith('//')) return `https:${url}`;
  return `${BASE}/${url.replace(/^\//, '')}`;
};

const slugOf = (link) => {
  const slug = String(link || '').split(/[?#]/)[0].replace(/\/+$/, '').split('/').pop();
  try {
    return decodeURIComponent(slug);
  } catch (error) {
    return slug;
  }
};

const plain = (html) => cheerio.load(String(html || '').replace(/<br\s*\/?>|<\/p>/gi, '\n')).text().trim();

const STATUS = {
  'on-going': 'ONGOING',
  'en curso': 'ONGOING',
  hiato: 'HIATUS',
  'on-hold': 'HIATUS',
  end: 'COMPLETED',
  finalizado: 'COMPLETED',
  canceled: 'CANCELLED',
};

const ratingOf = (tags) => {
  const text = tags.join(' ').toLowerCase();
  if (/hentai|smut|\+18|er[oó]tico|porn/.test(text)) return 18;
  if (/ecchi|adult|maduro|mature/.test(text)) return 16;
  return undefined;
};

const toManga = (item) => {
  const tags = (item.genres || []).map((genre) => genre.name).filter(Boolean);
  return {
    mangaId: slugOf(item.permalink),
    title: String(item.title),
    image: absolute(item.cover),
    referer: `${BASE}/`,
    tags,
    ageRating: ratingOf(tags),
    medium: 'comics',
  };
};

const toTime = (date) => {
  const found = String(date || '').match(/^(\d{2})\/(\d{2})\/(\d{4}) (\d{2}):(\d{2})/);
  if (!found) return undefined;
  return Date.UTC(+found[3], +found[2] - 1, +found[1], +found[4], +found[5]);
};

class Source {
  constructor() {
    this.manager = App.createRequestManager({});
    this.cache = new Map();
  }

  getSourceFeeds() {
    return [
      { id: 'discover', name: 'Populares' },
      { id: 'updated', name: 'Recientes' },
    ];
  }

  async getSearchTags() {
    const data = await api(this.manager, '/mangas/filters');
    return (data.genres || []).map((genre) => ({ id: genre.slug, label: genre.name }));
  }

  async getSearchResults(request, metadata) {
    const page = (metadata && metadata.page) || 1;
    const query = qs({
      page,
      per_page: PAGE_SIZE,
      search: request.title,
      genres: (request.includedTags || []).map((tag) => tag.id).join(','),
      feed: !request.title && request.feed === 'updated' ? 'updated' : 'discover',
      nsfw: App.getSourceSetting('showAdult') === 'true' ? undefined : 'false',
    });
    const data = await api(this.manager, `/mangas?${query}`);
    return {
      results: (data.items || []).map(toManga),
      metadata: data.pagination && data.pagination.has_next ? { page: page + 1 } : undefined,
    };
  }

  info(mangaId) {
    const saved = this.cache.get(mangaId);
    if (saved && Date.now() - saved.at < 120000) return saved.promise;
    const promise = api(this.manager, `/mangas/by-slug/${encodeURIComponent(mangaId)}`);
    this.cache.set(mangaId, { at: Date.now(), promise });
    promise.catch(() => this.cache.delete(mangaId));
    return promise;
  }

  async getMangaDetails(mangaId) {
    const item = await this.info(mangaId);
    const raw = String((item.status && item.status.raw) || '').toLowerCase();
    return {
      mangaInfo: {
        ...toManga(item),
        mangaId,
        desc: plain(item.description),
        status: STATUS[raw] || 'UNKNOWN',
        webURL: `${BASE}/series/${encodeURIComponent(mangaId)}`,
      },
    };
  }

  async getChapters(mangaId) {
    const { id } = await this.info(mangaId);
    const data = await api(this.manager, `/mangas/${id}/chapters?per_page=5000`);
    if (!Array.isArray(data.items)) throw new Error('MangaCrab: lista de capítulos inesperada');
    const seen = new Set();
    return data.items.reduce((list, item) => {
      const chapterId = slugOf(item.link);
      if (seen.has(chapterId)) return list;
      seen.add(chapterId);
      const title = String(item.title || chapterId);
      const number = title.match(/\d+(?:\.\d+)?/);
      list.push({
        id: chapterId,
        name: item.is_locked ? `${title} (Locked, VIP)` : title,
        number: number ? Number(number[0]) : undefined,
        time: toTime(item.date),
      });
      return list;
    }, []);
  }

  async getChapterDetails(mangaId, chapterId) {
    const { id } = await this.info(mangaId);
    const data = await api(this.manager, `/mangas/${id}/chapter?${qs({ chapter_slug: chapterId })}`);
    if (data.is_locked) throw new Error('Capítulo VIP bloqueado en MangaCrab');
    const content = data.content || {};
    const pages = [...(content.pages || []), ...(content.images || [])].map(absolute).filter(Boolean);
    if (!pages.length) {
      if (content.text) return { id: chapterId, mangaId, pages: [], text: plain(content.text) };
      throw new Error('MangaCrab no devolvió páginas para este capítulo');
    }
    const headers = { Referer: `${BASE}/` };
    if (data.security && data.security.enabled) headers.fansy = data.security.header;
    return { id: chapterId, mangaId, pages, referer: `${BASE}/`, headers };
  }
}

module.exports = { Source };
