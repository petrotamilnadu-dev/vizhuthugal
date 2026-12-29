// Reads the scheduled "விழுதுகள் செய்தி" emails and saves every story in them
// as an unpublished draft. Nothing here ever publishes: that only happens when
// the admin presses the publish button on /admin/drafts.
const crypto = require('crypto');
const { ImapFlow } = require('imapflow');
const { simpleParser } = require('mailparser');
const { db } = require('./db');
const { getSetting, setSetting } = require('./settings');

const SUBJECT_MARK = 'விழுதுகள் செய்தி'.normalize('NFC');
const LOOKBACK_DAYS = 3;
const POLL_MINUTES = 10;
const MAX_STORIES = 15;

function config() {
  const user = (process.env.NEWSMAIL_USER || '').trim();
  return {
    user,
    // Google shows app passwords with spaces between the groups; drop them.
    pass: (process.env.NEWSMAIL_APP_PASSWORD || '').replace(/\s+/g, ''),
    code: (process.env.NEWSMAIL_CODE || '').trim(),
    from: (process.env.NEWSMAIL_FROM || user).trim().toLowerCase(),
    host: process.env.NEWSMAIL_HOST || 'imap.gmail.com',
    port: parseInt(process.env.NEWSMAIL_PORT || '993', 10),
    secure: process.env.NEWSMAIL_SECURE !== 'false'
  };
}

function isConfigured() {
  const c = config();
  return !!(c.user && c.pass && c.code);
}

// ---------- Email -> plain lines ----------
function decodeEntities(s) {
  const named = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—', hellip: '…', lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”' };
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
    if (e[0] !== '#') return named[e.toLowerCase()] ?? m;
    const n = /^#x/i.test(e) ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
    return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : '';
  });
}

function htmlToLines(html) {
  const text = html
    .replace(/<(style|script|head)\b[\s\S]*?<\/\1>/gi, '')
    .replace(/\s+/g, ' ')
    // Keep the address when a link's visible text isn't the address itself.
    .replace(/<a\b[^>]*?href=["']([^"']+)["'][^>]*>(.*?)<\/a>/gi, (m, href, label) => (/https?:/i.test(label) ? label : `${label} ${href}`))
    .replace(/<br\s*\/?>|<\/?(p|div|h[1-6]|li|ul|ol|tr|table|hr|blockquote|section|article)\b[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, '');
  return cleanLines(decodeEntities(text).split('\n'));
}

function textToLines(text) {
  // Plain-text mail can be hard-wrapped, so only a blank line or a label
  // line starts a new line here.
  const out = [];
  let open = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) { open = false; continue; }
    if (open && !STORY.test(line) && !END.test(line) && !LABEL.test(line)) out[out.length - 1] += ' ' + line;
    else out.push(line);
    open = !STORY.test(line) && !/^செய்தி\s*:\s*$/.test(line);
  }
  return cleanLines(out);
}

// Article text is printed on the site as HTML, so angle brackets must never
// survive the import.
function cleanLines(lines) {
  return lines.map(l => l.replace(/[<>]/g, '').replace(/[\u200b\u2060\ufeff]/g, '').replace(/\s+/g, ' ').trim().normalize('NFC')).filter(Boolean);
}

// ---------- Lines -> stories ----------
const STORY = /^={2,}\s*செய்தி\s*\d+\s*={2,}$/;
const END = /^={2,}\s*முடிவு\s*={2,}$/;
const LABEL = /^(தலைப்பு|வகை|ஹூக்லைன்|ஆதாரம்|சரிபார்க்கவும்|செய்தி)\s*:\s*(.*)$/;
const FIELD = { 'தலைப்பு': 'title', 'வகை': 'category', 'ஹூக்லைன்': 'hooks', 'ஆதாரம்': 'source', 'சரிபார்க்கவும்': 'check', 'செய்தி': 'body' };

function parseStories(lines) {
  const stories = [];
  let cur = null;
  let field = null;
  for (const line of lines) {
    if (STORY.test(line)) {
      cur = { title: [], category: [], hooks: [], source: [], check: [], body: [] };
      stories.push(cur);
      field = null;
      continue;
    }
    if (END.test(line)) { cur = null; continue; }
    if (!cur) continue;
    // The article is the last field, so nothing inside it is read as a label.
    const m = field === 'body' ? null : line.match(LABEL);
    if (m) {
      field = FIELD[m[1]];
      if (m[2]) cur[field].push(m[2]);
    } else if (field) {
      cur[field].push(line);
    }
  }
  return stories.slice(0, MAX_STORIES).map(s => {
    const source = s.source.join(' ');
    const url = (source.match(/https?:\/\/[^\s|"']+/) || [null])[0];
    return {
      title: s.title.join(' ').slice(0, 200),
      category: s.category.join(' '),
      summary: s.hooks.map(h => h.replace(/^[-•*]\s*/, '')).join('\n'),
      sourceName: source.replace(url || '', '').replace(/\s*\|\s*(\|\s*)*/g, ' | ').replace(/^[\s|]+|[\s|]+$/g, '').slice(0, 200),
      sourceUrl: url,
      check: s.check.join(' '),
      content: s.body.join('\n\n')
    };
  }).filter(s => s.title && s.content);
}

function hasCode(lines, code) {
  const hash = v => crypto.createHash('sha256').update(v).digest();
  return lines.some(l => {
    const m = l.match(/^குறியீடு\s*:\s*(\S+)$/);
    return !!m && crypto.timingSafeEqual(hash(m[1]), hash(code));
  });
}

// ---------- Stories -> drafts ----------
function findCategoryId(name) {
  const cats = db.prepare('SELECT * FROM categories').all();
  const want = (name || '').trim().normalize('NFC').toLowerCase();
  const hit = cats.find(c => c.name.normalize('NFC').toLowerCase() === want || c.slug === want);
  // "தமிழ்நாடு" and anything unknown go to the general news category.
  const fallback = cats.find(c => c.slug === 'news');
  return (hit || fallback || { id: null }).id;
}

// Returns the number of new drafts, or a reason the email was not used.
function importParsed(parsed, helpers) {
  const c = config();
  const sender = (parsed.from && parsed.from.value && parsed.from.value[0] && parsed.from.value[0].address || '').toLowerCase();
  if (!(parsed.subject || '').normalize('NFC').includes(SUBJECT_MARK)) return { skipped: 'subject' };
  if (sender !== c.from) return { skipped: 'sender' };
  const lines = parsed.html ? htmlToLines(parsed.html) : textToLines(parsed.text || '');
  if (!hasCode(lines, c.code)) return { skipped: 'code' };

  const messageId = parsed.messageId || crypto.createHash('sha256').update(lines.join('\n')).digest('hex');
  const stories = parseStories(lines);
  if (!stories.length) return { skipped: 'empty' };

  const run = db.transaction(() => {
    // Remembered even after a draft is deleted, so it never comes back.
    const first = db.prepare('INSERT OR IGNORE INTO news_mail_imports (message_id) VALUES (?)').run(messageId);
    if (!first.changes) return 0;
    let added = 0;
    for (const s of stories) {
      if (db.prepare('SELECT 1 FROM articles WHERE title = ?').get(s.title)) continue;
      db.prepare(`
        INSERT INTO articles (title, slug, summary, content, category_id, published, position, mail_draft, source_name, source_url, check_note)
        VALUES (?, ?, ?, ?, ?, 0, ?, 1, ?, ?, ?)
      `).run(s.title, helpers.makeUniqueSlug(s.title), s.summary, s.content, findCategoryId(s.category),
        helpers.nextTopPosition(), s.sourceName, s.sourceUrl, s.check);
      added++;
    }
    return added;
  });
  return { added: run() };
}

// ---------- Mailbox ----------
let running = null;

function checkMail(helpers) {
  // A second caller (timer + button) shares the check already under way.
  if (!running) running = doCheck(helpers).finally(() => { running = null; });
  return running;
}

async function doCheck(helpers) {
  if (!isConfigured()) return { ok: false, message: 'Mail இணைப்பு இன்னும் அமைக்கப்படவில்லை' };
  const c = config();
  const client = new ImapFlow({
    host: c.host, port: c.port, secure: c.secure,
    auth: { user: c.user, pass: c.pass },
    logger: false, connectionTimeout: 20000, greetingTimeout: 15000, socketTimeout: 60000
  });
  client.on('error', e => console.error('[newsmail] connection:', e.message));

  let result;
  try {
    await client.connect();
    const boxes = await client.list();
    const all = boxes.find(b => b.specialUse === '\\All');
    // Read-only: the emails stay unread and untouched in the mailbox.
    await client.mailboxOpen(all ? all.path : 'INBOX', { readOnly: true });
    const since = new Date(Date.now() - LOOKBACK_DAYS * 86400000);
    const uids = (await client.search({ since, from: c.from }, { uid: true })) || [];

    const wanted = [];
    if (uids.length) {
      for await (const m of client.fetch(uids, { envelope: true }, { uid: true })) {
        const env = m.envelope || {};
        if (!(env.subject || '').normalize('NFC').includes(SUBJECT_MARK)) continue;
        if (env.messageId && db.prepare('SELECT 1 FROM news_mail_imports WHERE message_id = ?').get(env.messageId)) continue;
        wanted.push(m.uid);
      }
    }

    let added = 0;
    const problems = [];
    for (const uid of wanted) {
      const msg = await client.fetchOne(uid, { source: { maxLength: 2 * 1024 * 1024 } }, { uid: true });
      if (!msg || !msg.source) continue;
      const r = importParsed(await simpleParser(msg.source), helpers);
      if (r.added) added += r.added;
      if (r.skipped === 'code') problems.push('குறியீடு (code) பொருந்தவில்லை');
      if (r.skipped === 'empty') problems.push('mail format புரியவில்லை');
    }
    result = { ok: !problems.length, added, message: `${added} புதிய வரைவுகள்` + (problems.length ? ` — கவனிக்க: ${[...new Set(problems)].join(', ')}` : '') };
  } catch (e) {
    console.error('[newsmail] check failed:', e.message);
    result = {
      ok: false,
      message: e.authenticationFailed
        ? 'Gmail login ஆகவில்லை. App Password சரியா என்று பார்க்கவும்'
        : 'Mail server-ஐ தொடர்பு கொள்ள முடியவில்லை. பிறகு மீண்டும் முயற்சிக்கவும்'
    };
  } finally {
    try { await client.logout(); } catch (e) { client.close(); }
  }
  setSetting('newsmail_last_check', JSON.stringify({ at: new Date().toISOString(), ...result }));
  return result;
}

function lastCheck() {
  try { return JSON.parse(getSetting('newsmail_last_check') || 'null'); } catch (e) { return null; }
}

function startPolling(helpers) {
  if (!isConfigured()) {
    console.log('[newsmail] Not configured (NEWSMAIL_USER / NEWSMAIL_APP_PASSWORD / NEWSMAIL_CODE), mail drafts are off.');
    return;
  }
  const tick = () => checkMail(helpers).catch(e => console.error('[newsmail]', e.message));
  setTimeout(tick, 15000).unref();
  setInterval(tick, POLL_MINUTES * 60000).unref();
}

module.exports = { checkMail, startPolling, isConfigured, lastCheck, importParsed };
