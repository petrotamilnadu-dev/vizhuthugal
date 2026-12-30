// Everything search engines, Google News/Discover and link previews need:
// robots.txt, sitemaps, RSS, canonical URLs, structured data and light images.
const path = require('path');
const fs = require('fs');
const sharp = require('sharp');
const { db, DATA_DIR, UPLOADS_DIR } = require('./db');
const { getSetting } = require('./settings');

const SITE = (process.env.SITE_URL || 'https://vizhuthugal.live').replace(/\/+$/, '');
const PAGE_SIZE = 24;
const THUMBS_DIR = path.join(DATA_DIR, 'thumbs');
fs.mkdirSync(THUMBS_DIR, { recursive: true });

// Old headline URLs keep working after a title is edited.
db.exec(`CREATE TABLE IF NOT EXISTS slug_redirects (
  old_slug TEXT PRIMARY KEY,
  article_id INTEGER NOT NULL
)`);

// The Puducherry section was created with the meaningless address
// /category/category. Give it a real one; the old address redirects.
const CATEGORY_REDIRECTS = { category: 'puducherry' };
{
  const c = db.prepare("SELECT * FROM categories WHERE slug = 'category'").get();
  const taken = db.prepare("SELECT 1 FROM categories WHERE slug = 'puducherry'").get();
  if (c && !taken && c.name.normalize('NFC').trim() === 'புதுச்சேரி'.normalize('NFC')) {
    db.prepare("UPDATE categories SET slug = 'puducherry' WHERE id = ?").run(c.id);
  }
}

// ---------- Small helpers ----------
const esc = s => String(s ?? '')
  .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '')
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

// SQLite stores UTC as "YYYY-MM-DD HH:MM:SS".
const toDate = s => new Date(/[zZ]|[+-]\d\d:\d\d$/.test(s) ? s : `${String(s).replace(' ', 'T')}Z`);
const toIso = s => toDate(s).toISOString();
const formatDate = (s, month = 'long') =>
  toDate(s).toLocaleDateString('ta-IN', { year: 'numeric', month, day: 'numeric', timeZone: 'Asia/Kolkata' });
const modified = a => (a.updated_at && a.updated_at > a.created_at ? a.updated_at : a.created_at);

const articleUrl = slug => `${SITE}/news/${encodeURIComponent(slug)}`;
const categoryUrl = slug => `${SITE}/category/${encodeURIComponent(slug)}`;

function describe(a) {
  const text = ((a.summary || '').trim() || a.content || '').replace(/\s+/g, ' ').trim();
  if (text.length <= 160) return text;
  const cut = text.slice(0, 160);
  return `${cut.slice(0, Math.max(cut.lastIndexOf(' '), 100))}…`;
}

// ---------- Light images ----------
const SIZES = {
  480: { width: 480, ext: 'webp' },
  1200: { width: 1200, ext: 'webp' },
  share: { width: 1200, ext: 'jpg' } // WhatsApp/Facebook previews need a small JPEG
};

function thumb(image, size) {
  if (!image || !image.startsWith('/uploads/') || /\.gif$/i.test(image)) return image;
  return `/img/${size}/${path.basename(image)}.${SIZES[size].ext}`;
}

// One image at a time, so a busy page can't exhaust a small server's memory.
let queue = Promise.resolve();
const pending = new Map();

function makeThumb(src, out, size) {
  if (!pending.has(out)) {
    const job = queue.then(async () => {
      const tmp = `${out}.tmp`;
      const img = sharp(src).rotate().resize({ width: size.width, withoutEnlargement: true });
      await (size.ext === 'jpg'
        ? img.flatten({ background: '#ffffff' }).jpeg({ quality: 80 })
        : img.webp({ quality: 74 })).toFile(tmp);
      fs.renameSync(tmp, out);
    });
    queue = job.catch(() => {});
    pending.set(out, job.finally(() => pending.delete(out)));
  }
  return pending.get(out);
}

async function serveThumb(req, res, next) {
  const size = Object.hasOwn(SIZES, req.params.size) ? SIZES[req.params.size] : null;
  const m = /^([\w-]+\.\w+)\.(webp|jpg)$/.exec(req.params.file);
  if (!size || !m || m[2] !== size.ext) return next();
  const src = path.join(UPLOADS_DIR, m[1]);
  let srcStat;
  try { srcStat = fs.statSync(src); } catch (e) { return next(); }
  const out = path.join(THUMBS_DIR, `${req.params.size}-${req.params.file}`);
  try {
    // Rebuilt if the original changed afterwards (the watermark is added late).
    const fresh = fs.existsSync(out) && fs.statSync(out).mtimeMs >= srcStat.mtimeMs;
    if (!fresh) await makeThumb(src, out, size);
    const settled = Date.now() - srcStat.mtimeMs > 60000;
    res.sendFile(out, { maxAge: settled ? '30d' : 0 });
  } catch (e) {
    console.error('[seo] image failed for', m[1], '-', e.message);
    res.redirect(302, `/uploads/${m[1]}`);
  }
}

// ---------- Structured data ----------
// "<" is escaped so article text can never close the script tag.
const jsonLd = data => JSON.stringify(data).replace(/</g, '\\u003c').replace(/\u2028|\u2029/g, ' ');

function organization(locals) {
  return {
    '@type': 'NewsMediaOrganization',
    '@id': `${SITE}/#organization`,
    name: locals.SITE_NAME_EN,
    alternateName: [locals.SITE_NAME, 'விழுதுகள் மீடியா'],
    url: `${SITE}/`,
    logo: { '@type': 'ImageObject', url: `${SITE}/static/images/icon-512.png`, width: 512, height: 512 },
    email: 'vizhuthugalmedia@gmail.com',
    sameAs: [locals.SOCIAL_FACEBOOK, locals.SOCIAL_INSTAGRAM, locals.SOCIAL_YOUTUBE].filter(Boolean)
  };
}

function breadcrumb(items) {
  return {
    '@type': 'BreadcrumbList',
    itemListElement: items.map(([name, item], i) => ({ '@type': 'ListItem', position: i + 1, name, item }))
  };
}

function homeLd(locals) {
  return jsonLd({ '@context': 'https://schema.org', '@graph': [
    organization(locals),
    { '@type': 'WebSite', '@id': `${SITE}/#website`, url: `${SITE}/`, name: locals.SITE_NAME_EN,
      alternateName: locals.SITE_NAME, inLanguage: 'ta', publisher: { '@id': `${SITE}/#organization` } }
  ] });
}

function categoryLd(category) {
  return jsonLd({ '@context': 'https://schema.org',
    ...breadcrumb([['முகப்பு', `${SITE}/`], [category.name, categoryUrl(category.slug)]]) });
}

function articleLd(a, locals) {
  const url = articleUrl(a.slug);
  const crumbs = [['முகப்பு', `${SITE}/`]];
  if (a.category_name) crumbs.push([a.category_name, categoryUrl(a.category_slug)]);
  crumbs.push([a.title, url]);
  return jsonLd({ '@context': 'https://schema.org', '@graph': [
    {
      '@type': 'NewsArticle',
      headline: a.title,
      description: describe(a),
      ...(a.image ? { image: [SITE + thumb(a.image, 'share')] } : {}),
      datePublished: toIso(a.created_at),
      dateModified: toIso(modified(a)),
      inLanguage: 'ta',
      ...(a.category_name ? { articleSection: a.category_name } : {}),
      mainEntityOfPage: url,
      author: { '@type': 'Organization', name: locals.SITE_NAME_EN, url: `${SITE}/about` },
      publisher: organization(locals)
    },
    breadcrumb(crumbs)
  ] });
}

// ---------- Files for crawlers ----------
const PUBLISHED = `
  SELECT a.*, c.name AS category_name, c.slug AS category_slug
  FROM articles a LEFT JOIN categories c ON a.category_id = c.id
  WHERE a.published = 1`;

const xml = (res, body, type = 'application/xml') =>
  res.type(type).set('Cache-Control', 'public, max-age=300').send(`<?xml version="1.0" encoding="UTF-8"?>\n${body}`);

function robots(req, res) {
  res.type('text/plain').send([
    'User-agent: *', 'Disallow: /admin', '',
    `Sitemap: ${SITE}/sitemap.xml`, `Sitemap: ${SITE}/news-sitemap.xml`, ''
  ].join('\n'));
}

function sitemap(req, res) {
  const rows = db.prepare(`${PUBLISHED} ORDER BY a.created_at DESC LIMIT 45000`).all();
  const newest = rows[0] ? toIso(rows[0].created_at) : null;
  const url = (loc, lastmod, image) =>
    `<url><loc>${esc(loc)}</loc>${lastmod ? `<lastmod>${lastmod}</lastmod>` : ''}${image ? `<image:image><image:loc>${esc(image)}</image:loc></image:image>` : ''}</url>`;
  const latest = {};
  rows.forEach(a => { if (a.category_slug && !latest[a.category_slug]) latest[a.category_slug] = toIso(a.created_at); });
  const rateAt = getSetting('rate_updated_at');
  xml(res, `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:image="http://www.google.com/schemas/sitemap-image/1.1">
${[
    url(`${SITE}/`, newest),
    ...Object.entries(latest).map(([slug, at]) => url(categoryUrl(slug), at)),
    ...(rateAt ? [url(`${SITE}/rates`, toIso(rateAt))] : []),
    url(`${SITE}/videos`), url(`${SITE}/about`), url(`${SITE}/contact`), url(`${SITE}/privacy`),
    ...rows.map(a => url(articleUrl(a.slug), toIso(modified(a)), a.image ? SITE + thumb(a.image, 'share') : null))
  ].join('\n')}
</urlset>`);
}

// Google News reads only the last two days.
function newsSitemap(req, res) {
  const rows = db.prepare(`${PUBLISHED} AND a.created_at >= datetime('now', '-2 days') ORDER BY a.created_at DESC LIMIT 1000`).all();
  xml(res, `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:news="http://www.google.com/schemas/sitemap-news/0.9">
${rows.map(a => `<url><loc>${esc(articleUrl(a.slug))}</loc><news:news><news:publication><news:name>${esc(res.locals.SITE_NAME_EN)}</news:name><news:language>ta</news:language></news:publication><news:publication_date>${toIso(a.created_at)}</news:publication_date><news:title>${esc(a.title)}</news:title></news:news></url>`).join('\n')}
</urlset>`);
}

function feed(req, res) {
  const rows = db.prepare(`${PUBLISHED} ORDER BY a.created_at DESC LIMIT 30`).all();
  xml(res, `<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom" xmlns:media="http://search.yahoo.com/mrss/"><channel>
<title>${esc(res.locals.SITE_NAME_EN)}</title><link>${SITE}/</link><description>${esc(res.locals.SITE_TAGLINE)}</description><language>ta</language>
<atom:link href="${SITE}/feed.xml" rel="self" type="application/rss+xml"/>
${rows.map(a => `<item><title>${esc(a.title)}</title><link>${esc(articleUrl(a.slug))}</link><guid isPermaLink="false">vizhuthugal-${a.id}</guid><pubDate>${toDate(a.created_at).toUTCString()}</pubDate>${a.category_name ? `<category>${esc(a.category_name)}</category>` : ''}<description>${esc(describe(a))}</description>${a.image ? `<media:content url="${esc(SITE + thumb(a.image, 'share'))}" medium="image"/>` : ''}</item>`).join('\n')}
</channel></rss>`, 'application/rss+xml');
}

// ---------- Wiring ----------
// The free Render address shows the same site; without this Google sees two
// copies. Admin pages stay reachable there.
function redirectOldHost(req, res, next) {
  const pageRequest = req.method === 'GET' && !/^\/(admin|static|uploads|img)(\/|$)/.test(req.path);
  if (pageRequest && req.hostname === 'vizhuthugal.onrender.com') return res.redirect(301, SITE + req.originalUrl);
  next();
}

function locals(req, res, next) {
  let p = req.path.replace(/\/+$/, '');
  if (!p) p = '/';
  Object.assign(res.locals, {
    CANONICAL_URL: SITE + p,
    GOOGLE_VERIFY: getSetting('seo_google_verify', ''),
    BING_VERIFY: getSetting('seo_bing_verify', ''),
    GA4_ID: getSetting('seo_ga4_id', ''),
    WHATSAPP_CHANNEL: getSetting('social_whatsapp_channel', '')
  });
  next();
}

function registerRoutes(app) {
  app.get('/robots.txt', robots);
  app.get('/sitemap.xml', sitemap);
  app.get('/news-sitemap.xml', newsSitemap);
  app.get('/feed.xml', feed);
  app.get('/img/:size/:file', serveThumb);
  app.get('/about', (req, res) => res.render('about'));
  app.get('/contact', (req, res) => res.render('contact'));
}

function rememberSlug(oldSlug, newSlug, articleId) {
  db.prepare('INSERT OR REPLACE INTO slug_redirects (old_slug, article_id) VALUES (?, ?)').run(oldSlug, articleId);
  db.prepare('DELETE FROM slug_redirects WHERE old_slug = ?').run(newSlug);
}

function movedArticle(slug) {
  const row = db.prepare(`SELECT a.slug FROM slug_redirects r JOIN articles a ON a.id = r.article_id
    WHERE r.old_slug = ? AND a.published = 1`).get(slug);
  return row ? `/news/${encodeURIComponent(row.slug)}` : null;
}

function movedCategory(slug) {
  const to = Object.hasOwn(CATEGORY_REDIRECTS, slug) ? CATEGORY_REDIRECTS[slug] : null;
  return to && db.prepare('SELECT 1 FROM categories WHERE slug = ?').get(to) ? `/category/${to}` : null;
}

module.exports = {
  SITE, PAGE_SIZE, formatDate, describe, thumb, articleUrl, categoryUrl, homeLd, categoryLd, articleLd,
  redirectOldHost, locals, registerRoutes, rememberSlug, movedArticle, movedCategory
};
