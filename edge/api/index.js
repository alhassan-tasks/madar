// Thin transparent proxy: keeps cookies, POST bodies and redirects intact so the
// Madar app can live on a stable hostname while the Go server stays where it is.
const MADAR = process.env.MADAR_TARGET || 'https://madar-wi02.onrender.com';
const NILE = process.env.NILE_TARGET || 'https://nile-02ep.onrender.com';

export const config = { api: { bodyParser: false } };

export default async function handler(req, res) {
  // النيل ساكن على نفس الدومين تحت /nile، والباقي لمدار زي ما هو.
  let TARGET = MADAR;
  let url = req.url;
  if (url === '/nile' || url.startsWith('/nile?') || url.startsWith('/nile/')) {
    TARGET = NILE;
    url = url.slice('/nile'.length) || '/';
    if (url.startsWith('?')) url = '/' + url;
    if (url === '/') {
      res.statusCode = 308;
      res.setHeader('location', '/nile/');
      res.end();
      return;
    }
  }
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const body = chunks.length ? Buffer.concat(chunks) : undefined;

  const headers = {};
  for (const [k, v] of Object.entries(req.headers)) {
    if (['host', 'connection', 'content-length', 'accept-encoding'].includes(k)) continue;
    headers[k] = v;
  }
  headers['host'] = new URL(TARGET).host;

  let r;
  try {
    r = await fetch(TARGET + url, {
      method: req.method,
      headers,
      body: req.method === 'GET' || req.method === 'HEAD' ? undefined : body,
      redirect: 'manual',
    });
  } catch (e) {
    res.statusCode = 502;
    res.setHeader('content-type', 'text/plain; charset=utf-8');
    res.end('bad gateway');
    return;
  }

  res.statusCode = r.status;
  r.headers.forEach((v, k) => {
    if (['content-encoding', 'transfer-encoding', 'connection', 'content-length'].includes(k)) return;
    res.setHeader(k, v);
  });
  const buf = Buffer.from(await r.arrayBuffer());
  res.end(buf);
}
