// Posts a published article, as a link, to the connected Facebook Page.
// Called only from the admin routes when the "Facebook" box is ticked.
const { db } = require('./db');
const { getSetting, setSetting } = require('./settings');

const API = (process.env.FACEBOOK_API_BASE || 'https://graph.facebook.com/v25.0').replace(/\/+$/, '');
const SITE = (process.env.SITE_URL || 'https://vizhuthugal.live').replace(/\/+$/, '');
const TIMEOUT_MS = parseInt(process.env.FACEBOOK_TIMEOUT_MS || '20000', 10);
const NEEDED = ['pages_show_list', 'pages_read_engagement', 'pages_manage_posts'];

// A post that was in flight when the server stopped may or may not be on
// Facebook, so it is flagged for a human look instead of being sent again.
db.prepare("UPDATE articles SET fb_status = 'unknown', fb_error = ? WHERE fb_status = 'sending'")
  .run('அனுப்பும்போது server restart ஆனது');

class FacebookError extends Error {
  constructor(message, { unsure = false } = {}) { super(message); this.unsure = unsure; }
}

function explain(err) {
  const code = err && err.code;
  if (code === 190) return 'Facebook இணைப்பு காலாவதியாகிவிட்டது. Admin → Facebook பக்கத்தில் மீண்டும் இணைக்கவும்';
  if (code === 10 || (code >= 200 && code < 300)) return 'Page-ல் post போட அனுமதி இல்லை (pages_manage_posts)';
  if (code === 4 || code === 17 || code === 32 || code === 613) return 'Facebook limit தாண்டிவிட்டது. சிறிது நேரம் கழித்து முயற்சிக்கவும்';
  if (code === 368) return 'Facebook இந்த post-ஐ தற்காலிகமாகத் தடுத்துள்ளது';
  const text = String((err && err.message) || 'தெரியாத பிழை').slice(0, 200);
  return `Facebook பிழை${code ? ` (${code})` : ''}: ${text}`;
}

// Never logs the URL or body: both can carry tokens.
async function call(method, path, params) {
  const body = new URLSearchParams(params);
  let res, data;
  try {
    res = await fetch(`${API}${path}${method === 'GET' ? `?${body}` : ''}`, {
      method,
      body: method === 'GET' ? undefined : body,
      signal: AbortSignal.timeout(TIMEOUT_MS)
    });
    data = await res.json();
  } catch (e) {
    throw new FacebookError('Facebook-லிருந்து சரியான பதில் வரவில்லை', { unsure: true });
  }
  if (!res.ok || data.error) throw new FacebookError(explain(data.error), { unsure: res.status >= 500 });
  return data;
}

// ---------- Connection ----------
function connection() {
  const pageId = getSetting('fb_page_id');
  const token = getSetting('fb_page_token');
  return pageId && token ? { pageId, token, name: getSetting('fb_page_name', '') } : null;
}
const isConnected = () => !!connection();

// Turns the short-lived token from the Graph API Explorer into Page tokens
// that do not run out. The app secret is used here once and never stored.
async function fetchPages({ appId, appSecret, userToken }) {
  const long = await call('GET', '/oauth/access_token', {
    grant_type: 'fb_exchange_token', client_id: appId, client_secret: appSecret, fb_exchange_token: userToken
  });
  const info = await call('GET', '/debug_token', { input_token: long.access_token, access_token: `${appId}|${appSecret}` });
  const scopes = (info.data && info.data.scopes) || [];
  const missing = NEEDED.filter(s => !scopes.includes(s));
  if (missing.length) throw new FacebookError(`இந்த அனுமதிகள் இல்லை: ${missing.join(', ')}. Token எடுக்கும்போது அவற்றைச் சேர்க்கவும்`);

  const list = await call('GET', '/me/accounts', { fields: 'id,name,access_token,tasks', limit: '100', access_token: long.access_token });
  const pages = (list.data || []).filter(p => p.access_token && (!p.tasks || p.tasks.includes('CREATE_CONTENT')));
  if (!pages.length) throw new FacebookError('Post போட அனுமதி உள்ள Page எதுவும் கிடைக்கவில்லை. Token எடுக்கும்போது உங்கள் Page-ஐ தேர்வு செய்யவும்');
  return pages.map(p => ({ id: p.id, name: p.name, token: p.access_token }));
}

function savePage(page) {
  setSetting('fb_page_id', page.id);
  setSetting('fb_page_name', page.name);
  setSetting('fb_page_token', page.token);
}

function disconnect() {
  ['fb_page_id', 'fb_page_name', 'fb_page_token'].forEach(k => setSetting(k, ''));
}

async function testConnection() {
  const c = connection();
  if (!c) throw new FacebookError('Facebook இன்னும் இணைக்கப்படவில்லை');
  return call('GET', `/${c.pageId}`, { fields: 'name', access_token: c.token });
}

// ---------- Sharing ----------
function articleUrl(slug) {
  return `${SITE}/news/${encodeURIComponent(slug)}`;
}

async function shareArticle(id) {
  const c = connection();
  if (!c) return;
  // Claiming the row first means a double click or an edit can't post twice.
  const claimed = db.prepare(`
    UPDATE articles SET fb_status = 'sending', fb_error = NULL
    WHERE id = ? AND published = 1 AND fb_post_id IS NULL
      AND (fb_status IS NULL OR fb_status IN ('failed', 'unknown'))
  `).run(id);
  if (!claimed.changes) return;

  const a = db.prepare('SELECT title, summary, slug FROM articles WHERE id = ?').get(id);
  try {
    const r = await call('POST', `/${c.pageId}/feed`, {
      message: [a.title, (a.summary || '').trim()].filter(Boolean).join('\n\n'),
      link: articleUrl(a.slug),
      access_token: c.token
    });
    if (!r.id) throw new FacebookError('Facebook post எண் வரவில்லை', { unsure: true });
    db.prepare("UPDATE articles SET fb_status = 'posted', fb_post_id = ? WHERE id = ?").run(String(r.id), id);
  } catch (e) {
    console.error('[facebook] article', id, e.message);
    db.prepare('UPDATE articles SET fb_status = ?, fb_error = ? WHERE id = ?').run(e.unsure ? 'unknown' : 'failed', e.message, id);
  }
}

module.exports = { FacebookError, isConnected, connection, fetchPages, savePage, disconnect, testConnection, shareArticle };
