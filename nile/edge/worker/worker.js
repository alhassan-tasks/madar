/* النيل — Cloudflare Worker proxy.
   نسخة شفافة تمامًا من نفس الـproxy اللي على Vercel: بتوصّل الطلب للسيرفر
   (Render) وترجّع الرد زي ما هو — نفس الكوكيز، نفس الجلسات، نفس قاعدة Neon.
   مفيش أي بيانات بتتخزن هنا، ومفيش أي تعديل على الطلبات أو الردود. */

const TARGET = 'https://madar-wi02.onrender.com';

const DROP_REQ = [
  'host', 'content-length', 'connection', 'accept-encoding',
  'cf-connecting-ip', 'cf-ray', 'cf-ipcountry', 'cf-visitor',
  'x-forwarded-proto', 'x-real-ip', 'cdn-loop',
];
const DROP_RES = ['content-encoding', 'transfer-encoding', 'connection', 'content-length'];

export default {
  async fetch(request) {
    const url = new URL(request.url);
    const origin = new URL(TARGET);
    const dest = origin.origin + url.pathname + url.search;

    const headers = new Headers();
    for (const [k, v] of request.headers) {
      if (DROP_REQ.includes(k.toLowerCase())) continue;
      headers.set(k, v);
    }
    headers.set('host', origin.host);
    // السيرفر بيحدّ المحاولات بحسب IP العميل، فبنبعت IP الحقيقي مش IP كلاودفلير.
    const ip = request.headers.get('cf-connecting-ip');
    if (ip) headers.set('x-forwarded-for', ip);

    const method = request.method.toUpperCase();
    const hasBody = method !== 'GET' && method !== 'HEAD';

    let res;
    try {
      res = await fetch(dest, {
        method,
        headers,
        body: hasBody ? request.body : undefined,
        redirect: 'manual',
      });
    } catch (e) {
      return new Response('bad gateway', {
        status: 502,
        headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' },
      });
    }

    const out = new Headers();
    for (const [k, v] of res.headers) {
      if (DROP_RES.includes(k.toLowerCase())) continue;
      if (k.toLowerCase() === 'set-cookie') continue;
      out.set(k, v);
    }
    const cookies = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
    for (const c of cookies) out.append('set-cookie', c);

    return new Response(res.body, { status: res.status, headers: out });
  },
};
