const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');

const PORT = process.env.PORT || 10000;
const API_KEY = process.env.API_KEY;
const COOKIES = '/etc/secrets/cookies.txt';
let busy = false; // isang download lang kada oras (maliit ang RAM ng free tier)

function json(res, code, error) {
  res.writeHead(code, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error }));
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

function run(args) {
  return new Promise((resolve, reject) => {
    execFile('yt-dlp', args, { timeout: 600000, maxBuffer: 5 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) reject(new Error(stderr || err.message));
      else resolve(stdout);
    });
  });
}

http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname === '/') return res.end('API OK');
  if (url.pathname !== '/api/mp3') return json(res, 404, 'Not found');
  if (!API_KEY || req.headers['x-api-key'] !== API_KEY) return json(res, 401, 'Mali ang API key');

  const id = videoId(url.searchParams.get('url'));
  if (!id) return json(res, 400, 'Invalid na YouTube URL');
  if (busy) return json(res, 429, 'May dina-download pa, subukan ulit mamaya');
  busy = true;

  let dir;
  try {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-'));
    const args = [
      '--no-playlist', '--no-progress', '--no-cache-dir',
      '--js-runtimes', 'node',
      '--match-filter', 'duration <= 600 & !is_live',
      '-f', 'bestaudio/best',
      '-x', '--audio-format', 'mp3', '--audio-quality', '128K',
      '--no-simulate', '--print', '%(title)s',
      '-o', path.join(dir, 'audio.%(ext)s'),
    ];
    if (fs.existsSync(COOKIES)) {
      // read-only ang /etc/secrets, kaya kopya ang gagamitin
      const copy = path.join(dir, 'cookies.txt');
      fs.writeFileSync(copy, fs.readFileSync(COOKIES), { mode: 0o600 });
      args.push('--cookies', copy);
    }
    args.push('https://www.youtube.com/watch?v=' + id);

    const stdout = await run(args);
    const file = path.join(dir, 'audio.mp3');
    if (!fs.existsSync(file)) return json(res, 422, 'Lampas 10 minutes o live stream');

    const title = Array.from(stdout.trim() || id).slice(0, 100).join('');
    res.writeHead(200, {
      'Content-Type': 'audio/mpeg',
      'Content-Length': fs.statSync(file).size,
      'X-Title': encodeURIComponent(title),
      'Cache-Control': 'no-store',
    });
    await require('stream/promises').pipeline(fs.createReadStream(file), res);
  } catch (e) {
    console.error(e.message);
    if (res.headersSent) res.destroy();
    else if (e.message.includes('Sign in to confirm')) json(res, 502, 'Na-block ng YouTube ang server, palitan ang cookies');
    else json(res, 502, 'Hindi na-download, tingnan ang Render logs');
  } finally {
    busy = false;
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
}).listen(PORT, () => console.log('Listening on ' + PORT));
