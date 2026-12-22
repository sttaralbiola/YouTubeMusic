const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const { pipeline } = require('stream/promises');

const PORT = process.env.PORT || 10000;
const API_KEY = process.env.API_KEY;
const COOKIES = '/etc/secrets/cookies.txt';
const MAX = Number(process.env.MAX_SECONDS) || 1200;
const busy = { mp3: false, search: false };

function send(res, code, body) {
  res.writeHead(code, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

function videoId(raw) {
  try {
    const u = new URL(raw);
    const host = u.hostname.replace(/^(www|m|music)\./, '');
    let id = null;
    if (host === 'youtu.be') id = u.pathname.slice(1);
    else if (host === 'youtube.com') {
      id = u.searchParams.get('v') || (u.pathname.match(/^\/(?:shorts|live)\/([^/]+)/) || [])[1];
    }
    return /^[\w-]{11}$/.test(id || '') ? id : null;
  } catch {
    return null;
  }
}

function ytdlp(dir, args) {
  const base = ['--no-playlist', '--no-progress', '--no-cache-dir', '--js-runtimes', 'node'];
  if (fs.existsSync(COOKIES)) {
    const copy = path.join(dir, 'cookies.txt');
    fs.writeFileSync(copy, fs.readFileSync(COOKIES), { mode: 0o600 });
    base.push('--cookies', copy);
  }
  return new Promise((resolve, reject) => {
    execFile('yt-dlp', base.concat(args), { timeout: 600000, maxBuffer: 20 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) reject(new Error(stderr || err.message));
      else resolve(stdout);
    });
  });
}

async function search(res, dir, q) {
  const id = videoId(q);
  const target = id ? 'https://www.youtube.com/watch?v=' + id : 'ytsearch15:' + q;
  const data = JSON.parse(await ytdlp(dir, ['--flat-playlist', '-J', target]));
  const results = (data.entries || [data])
    .filter(v => v.id && v.live_status !== 'is_live' && !(v.duration > MAX))
    .map(v => ({ id: v.id, title: v.title || v.id, channel: v.channel || v.uploader || '', duration: Math.floor(v.duration || 0) }));
  send(res, 200, { results });
}

async function mp3(res, dir, id) {
  const stdout = await ytdlp(dir, [
    '--match-filters', `!is_live & duration <=? ${MAX}`,
    '-f', 'bestaudio/best',
    '-x', '--audio-format', 'mp3', '--audio-quality', '128K',
    '--no-simulate', '--print', 'pre_process:%(.{title,duration,live_status})j',
    '-o', path.join(dir, 'audio.%(ext)s'),
    'https://www.youtube.com/watch?v=' + id,
  ]);
  let info = {};
  try { info = JSON.parse(stdout.trim().split('\n')[0]); } catch {}
  const file = path.join(dir, 'audio.mp3');
  if (!fs.existsSync(file)) {
    console.error('No file for ' + id, stdout);
    if (info.live_status === 'is_live') return send(res, 422, { error: 'Live streams are not supported' });
    if (info.duration > MAX) return send(res, 422, { error: `Video is longer than ${MAX / 60} minutes` });
    return send(res, 502, { error: 'No audio file was created, check the Render logs' });
  }
  res.writeHead(200, {
    'Content-Type': 'audio/mpeg',
    'Content-Length': fs.statSync(file).size,
    'X-Title': encodeURIComponent(Array.from(info.title || id).slice(0, 100).join('')),
    'Cache-Control': 'no-store',
  });
  await pipeline(fs.createReadStream(file), res);
}

http.createServer(async (req, res) => {
  let url;
  try { url = new URL(req.url, 'http://localhost'); }
  catch { return send(res, 400, { error: 'Bad request' }); }
  if (url.pathname === '/') return res.end('API OK');
  const kind = { '/api/mp3': 'mp3', '/api/search': 'search' }[url.pathname];
  if (!kind) return send(res, 404, { error: 'Not found' });
  if (!API_KEY || req.headers['x-api-key'] !== API_KEY) return send(res, 401, { error: 'Wrong API key' });

  const arg = kind === 'mp3' ? videoId(url.searchParams.get('url')) : (url.searchParams.get('q') || '').trim().slice(0, 200);
  if (!arg) return send(res, 400, { error: 'Invalid search or YouTube URL' });
  if (busy[kind]) return send(res, 429, { error: 'Server is busy, try again' });
  busy[kind] = true;

  let dir;
  try {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-'));
    await (kind === 'mp3' ? mp3 : search)(res, dir, arg);
  } catch (e) {
    console.error(e.message);
    if (res.headersSent) res.destroy();
    else if (e.message.includes('Sign in to confirm')) send(res, 502, { error: 'YouTube blocked the server, update your cookies' });
    else send(res, 502, { error: 'Request failed, check the Render logs' });
  } finally {
    busy[kind] = false;
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
}).listen(PORT, () => console.log('Listening on ' + PORT));
