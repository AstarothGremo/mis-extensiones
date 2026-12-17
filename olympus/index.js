// Olympus Scanlation para Sumizuri y Boundless Reader.
// Portado de la extensión es.olympusscanlation de Keiyoushi (Mihon), leída desde su classes.dex.
// Solo usa App y cheerio, que es lo que ofrecen ambas apps.
// Las portadas y páginas llevan el Referer del sitio, que el servidor de imágenes exige.

const DEFAULT_BASE = 'https://olympusxyz.com';
// La extensión original descubre el dominio vigente leyendo el og:url de esta página.
const DOMAIN_FINDER = 'https://olympus.pages.dev';
// Las imágenes y portadas viven en este servidor.
const MEDIA_BASE = 'https://media.imagesolymp.xyz';

// Ponlo en true para que getChapterDetails muestre un error con las URLs de las imágenes (solo para diagnosticar).
const DEBUG_PAGES = false;

let baseCache = null;
let filtersCache = null;
let seriesCache = null;
// Olympus cambia el slug de cada serie a diario. El id numérico no cambia, así que se guarda id -> slug actual.
let slugById = {};

// Una petición GET con el rate limit de siempre.
async function fetchRaw(url, headers) {
  const manager = App.createRequestManager({ rateLimit: { requestsPerSecond: 4 } });
  return manager.schedule(App.createRequest({ url: url, method: 'GET', headers: headers || {} }));
}

// Dominio actual del sitio. Si no se puede averiguar, usa el de por defecto.
async function getBase() {
  if (baseCache) return baseCache;
  let base = DEFAULT_BASE;
  try {
    const res = await fetchRaw(DOMAIN_FINDER, { Accept: 'text/html' });
    if (res.status >= 200 && res.status < 300) {
      const $ = cheerio.load(res.data);
      const og = $('meta[property="og:url"]').attr('content');
      const m = og && og.match(/^https?:\/\/[^\/]+/);
      if (m && m[0].indexOf('pages.dev') === -1) base = m[0];
    }
  } catch (e) {
    // Se queda con el dominio por defecto.
  }
  baseCache = base;
  return base;
}

// Pide JSON a la API del sitio.
async function api(path) {
  const base = await getBase();
  const res = await fetchRaw(base + path, { Accept: 'application/json', Referer: base + '/' });
  if (res.status < 200 || res.status >= 300) throw new Error('HTTP ' + res.status + ' en ' + path);
  return typeof res.data === 'string' ? JSON.parse(res.data) : res.data;
}

// Convierte una portada o ruta del sitio en una dirección completa.
function fixUrl(url) {
  if (!url) return '';
  url = String(url);
  if (url.indexOf('//') === 0) return 'https:' + url;
  if (/^https?:\/\//i.test(url) || url.indexOf('data:') === 0) return url;
  if (/^\/?comics\//.test(url)) return MEDIA_BASE + (url.charAt(0) === '/' ? '' : '/') + url;
  if (url.charAt(0) === '/') return (baseCache || DEFAULT_BASE) + url;
  return (baseCache || DEFAULT_BASE) + '/' + url;
}

// Géneros y estados que el sitio ofrece como filtros.
async function getFilters() {
  if (filtersCache) return filtersCache;
  const res = await api('/api/genres-statuses');
  filtersCache = { genres: res.genres || [], statuses: res.statuses || [] };
  return filtersCache;
}

// La API no siempre usa la misma forma:
//   { data: [...], current_page, last_page }
//   { data: { series: { data: [...], current_page, last_page } } }
// Esta función las entiende todas y devuelve siempre { items, current, last }.
function unwrap(res) {
  let node = res && res.data;
  if (node && !Array.isArray(node) && node.series) node = node.series;
  if (Array.isArray(node)) return { items: node, current: res.current_page, last: res.last_page };
  const inner = node || {};
  const items = Array.isArray(inner.data) ? inner.data : [];
  return { items: items, current: inner.current_page || res.current_page, last: inner.last_page || res.last_page };
}

// Apunta el slug actual de cada serie que pasa por aquí.
function remember(items) {
  (Array.isArray(items) ? items : []).forEach(function (i) {
    if (i && i.id != null && i.slug) slugById[String(i.id)] = i.slug;
  });
}

// Lista completa de series: sirve para buscar por título y para saber el slug de hoy de cada id.
async function getSeriesList(force) {
  if (seriesCache && !force) return seriesCache;
  const res = await api('/api/series/list');
  seriesCache = unwrap(res).items;
  remember(seriesCache);
  return seriesCache;
}

// Devuelve el slug actual de una serie a partir de su id.
// Las series guardadas con la versión anterior tienen un slug como identificador: se usan tal cual.
async function resolveSlug(mangaId, force) {
  const key = String(mangaId);
  if (!/^\d+$/.test(key)) return key;
  if (!force && slugById[key]) return slugById[key];
  await getSeriesList(true);
  if (slugById[key]) return slugById[key];
  throw new Error('No se encontró la serie ' + key + ' en la lista del sitio');
}

// Ejecuta fn con el slug de hoy; si el sitio responde 404 porque el slug cambió, lo busca de nuevo y reintenta una vez.
async function withSlug(mangaId, fn) {
  const slug = await resolveSlug(mangaId, false);
  try {
    return await fn(slug);
  } catch (e) {
    if (!/HTTP (404|410)\b/.test(String((e && e.message) || e))) throw e;
    const fresh = await resolveSlug(mangaId, true);
    if (fresh === slug) throw e;
    return await fn(fresh);
  }
}

// Convierte los items de la API al formato de Sumizuri, quitando novelas y repetidos.
function toResults(items) {
  remember(items);
  const seen = {};
  const out = [];
  (Array.isArray(items) ? items : []).forEach(function (item) {
    if (!item || (!item.slug && item.id == null)) return;
    if (item.type && item.type !== 'comic') return;
    const id = item.id != null ? String(item.id) : item.slug;
    if (seen[id]) return;
    seen[id] = true;
    out.push({ mangaId: id, title: item.name, image: fixUrl(item.cover), referer: (baseCache || DEFAULT_BASE) + '/' });
  });
  return out;
}

function nextPage(info, page) {
  return info.last && page < info.last ? { page: page + 1 } : undefined;
}

// Convierte una ruta relativa en absoluta usando la dirección de la página donde apareció.
function resolveUrl(src, pageUrl) {
  if (/^https?:\/\//i.test(src)) return src;
  if (src.indexOf('//') === 0) return 'https:' + src;
  const m = pageUrl.match(/^(https?:\/\/[^\/]+)(\/[^?#]*)?/i);
  const origin = m ? m[1] : pageUrl;
  if (src.charAt(0) === '/') return origin + src;
  const dir = ((m && m[2]) || '/').replace(/[^\/]*$/, '');
  return origin + dir + src;
}

// La imagen real puede estar en src o, si la página la carga perezosa, en data-src.
function pickSrc($el) {
  const list = [$el.attr('src'), $el.attr('data-src'), $el.attr('data-lazy-src'), $el.attr('data-original')];
  for (let i = 0; i < list.length; i++) {
    const c = (list[i] || '').trim();
    if (c && c.indexOf('data:') !== 0) return c;
  }
  return '';
}

// Headers de un Chrome de Android al abrir una página, como hace la extensión original.
// El sitio parece dar imágenes de relleno a quien no se ve como un navegador.
const BROWSER_UA = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Mobile Safari/537.36';
const BROWSER_CH_UA = '"Chromium";v="140", "Not=A?Brand";v="24", "Google Chrome";v="140"';

function browserHeaders(referer) {
  const h = {
    'User-Agent': BROWSER_UA,
    'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'Accept-Language': 'es-ES,es;q=0.9,en;q=0.8',
    'Upgrade-Insecure-Requests': '1',
    'Sec-Fetch-Dest': 'document',
    'Sec-Fetch-Mode': 'navigate',
    'Sec-Fetch-User': '?1',
    'Sec-CH-UA': BROWSER_CH_UA,
    'Sec-CH-UA-Mobile': '?1',
    'Sec-CH-UA-Platform': '"Android"',
    'Priority': 'u=0, i',
  };
  if (referer) {
    h['Referer'] = referer;
    h['Sec-Fetch-Site'] = 'same-origin';
  } else {
    h['Sec-Fetch-Site'] = 'none';
  }
  return h;
}

// Las imágenes de relleno del sitio se llaman siempre /cp/cp-N.jpg, sea cual sea el capítulo.
function isDecoy(pages) {
  return pages.length > 0 && pages.every(function (u) { return /\/cp\/cp-\d+\.[a-z]+/i.test(u); });
}

class Source {
  getSourceFeeds() {
    return [
      { id: 'popular', name: 'Populares' },
      { id: 'latest', name: 'Últimas actualizaciones' },
      { id: 'all', name: 'Todas las series' },
    ];
  }

  // Géneros normales, y estados con el prefijo "status-".
  async getSearchTags() {
    const f = await getFilters();
    const genres = f.genres.map((g) => ({ id: String(g.id), label: g.name }));
    const statuses = f.statuses.map((s) => ({ id: 'status-' + s.id, label: 'Estado: ' + s.name }));
    return genres.concat(statuses);
  }

  async getSearchResults(request, metadata) {
    const page = (metadata && metadata.page) || 1;
    const title = (request.title || '').trim();
    const tags = request.includedTags || [];

    // Búsqueda por texto: la extensión original filtra la lista completa en local.
    if (title) {
      const q = title.toLowerCase();
      const list = await getSeriesList(false);
      const found = list.filter((s) => s.name && s.name.toLowerCase().indexOf(q) !== -1);
      return { results: toResults(found), metadata: undefined };
    }

    // Con filtros, o en "Todas": /api/series admite genres y status.
    const genre = tags.filter((t) => String(t.id).indexOf('status-') !== 0)[0];
    const status = tags.filter((t) => String(t.id).indexOf('status-') === 0)[0];
    const feed = request.feed || 'all';

    let path;
    if (!genre && !status && feed === 'popular') {
      path = '/api/rankings?page=' + page + '&period=total_ranking';
    } else if (!genre && !status && feed === 'latest') {
      path = '/api/new-chapters?page=' + page;
    } else {
      path = '/api/series?page=' + page + '&type=comic';
      if (genre) path += '&genres=' + encodeURIComponent(genre.id);
      if (status) path += '&status=' + encodeURIComponent(String(status.id).replace('status-', ''));
    }

    const info = unwrap(await api(path));
    return { results: toResults(info.items), metadata: nextPage(info, page) };
  }

  async getMangaDetails(mangaId) {
    let usedSlug = '';
    const res = await withSlug(mangaId, function (slug) {
      usedSlug = slug;
      return api('/api/series/' + encodeURIComponent(slug) + '?type=comic');
    });
    const m = res.data || res;
    const f = await getFilters();

    // El estado llega como { id }; su nombre sale de la lista de estados.
    let statusName = '';
    const st = f.statuses.filter((s) => m.status && s.id === m.status.id)[0];
    if (st && st.name) statusName = st.name.toLowerCase();
    const completed = statusName.indexOf('final') !== -1 || statusName.indexOf('complet') !== -1;

    return {
      mangaInfo: {
        mangaId: String(mangaId),
        title: m.name,
        image: fixUrl(m.cover),
        referer: (baseCache || DEFAULT_BASE) + '/',
        desc: m.summary || '',
        status: completed ? 'COMPLETED' : 'ONGOING',
        tags: (m.genres || []).map((g) => String(g.name || '').trim()).filter(Boolean),
        webURL: (baseCache || DEFAULT_BASE) + '/series/comic-' + usedSlug,
      },
    };
  }

  async getChapters(mangaId) {
    const all = await withSlug(mangaId, async function (slug) {
      const out = [];
      const seen = {};
      let total = Infinity;
      for (let page = 1; page <= 200 && out.length < total; page++) {
        const res = await api('/api/series/' + encodeURIComponent(slug) + '/chapters?page=' + page + '&direction=desc&type=comic');
        const list = res.data || [];
        if (!list.length) break;
        let added = 0;
        list.forEach(function (c) {
          if (seen[c.id]) return;
          seen[c.id] = true;
          out.push(c);
          added++;
        });
        if (!added) break;
        if (res.meta && res.meta.total != null) total = res.meta.total;
      }
      return out;
    });
    return all.map((c) => {
      const t = c.published_at ? new Date(c.published_at).getTime() : NaN;
      return {
        id: String(c.id),
        chapterId: String(c.id),
        name: 'Capitulo ' + c.name,
        number: parseFloat(c.name) || 0,
        time: isNaN(t) ? undefined : t,
      };
    });
  }

  // Las páginas no vienen de la API: se leen del HTML del capítulo.
  // El sitio redirige a otros dominios, así que las rutas relativas se resuelven contra el dominio final.
  async getChapterDetails(mangaId, chapterId) {
    const base = await getBase();

    const result = await withSlug(mangaId, async function (slug) {
      const url = base + '/capitulo/' + chapterId + '/comic-' + slug;

      // Primero como si vinieras navegando dentro del sitio; si da relleno, como si abrieras el enlace directo.
      const attempts = [base + '/', null];
      let pages = [];
      let pageUrl = base;
      let rawFirst = '';
      let res = null;
      let used = 0;

      for (let t = 0; t < attempts.length; t++) {
        used = t + 1;
        res = await fetchRaw(url, browserHeaders(attempts[t]));
        if (res.status < 200 || res.status >= 300) throw new Error('HTTP ' + res.status + ' en ' + url);
        const $ = cheerio.load(res.data);

        // Dirección final de la página: la de la respuesta si existe; si no, la que declara el propio HTML.
        pageUrl = res.url || (res.request && res.request.url) || res.finalUrl || '';
        if (!/^https?:\/\//i.test(pageUrl)) {
          pageUrl = $('meta[property="og:url"]').attr('content') || $('link[rel="canonical"]').attr('href') || base;
        }

        pages = [];
        rawFirst = '';
        $('main.strip div.panel > img').each(function (i, el) {
          const raw = pickSrc($(el));
          if (!raw) return;
          if (!rawFirst) rawFirst = raw;
          pages.push(resolveUrl(raw, pageUrl));
        });
        if (pages.length && !isDecoy(pages)) break;
      }

      if (DEBUG_PAGES) {
        // Solo los nombres de las cookies que el sitio entrega, para saber si las imágenes dependen de una sesión.
        const h = (res && res.headers) || {};
        let sc = h['set-cookie'] || h['Set-Cookie'] || '';
        if (Array.isArray(sc)) sc = sc.join(', ');
        const cookies = String(sc).split(/,(?=\s*[^;,=\s]+=)/).map(function (c) { return c.split('=')[0].trim(); }).filter(Boolean).join(',');
        throw new Error('DEBUG slug=' + slug + ' | intento=' + used + ' | relleno=' + isDecoy(pages) + ' | final=' + pageUrl +
          ' | total=' + pages.length + ' | crudo=' + rawFirst + ' | p1=' + pages[0] + ' | ultima=' + pages[pages.length - 1] +
          ' | cookies=' + (cookies || 'ninguna'));
      }

      if (!pages.length) throw new Error('No se encontraron imágenes en ' + url);
      if (isDecoy(pages)) {
        throw new Error('El sitio devolvió imágenes de relleno (cp-N) para este capítulo: lo tomó por un bot. Prueba más tarde.');
      }
      return pages;
    });

    return { id: chapterId, mangaId: mangaId, pages: result, referer: base + '/', headers: { Referer: base + '/' } };
  }
}

module.exports = { Source };
