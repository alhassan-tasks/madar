# النيل على Cloudflare Workers (نسخة اختبار)

نسخة شفافة من نفس الـproxy اللي على Vercel، من غير أي تغيير في السيرفر أو
قاعدة البيانات: نفس الجلسات ونفس الكوكيز، لأن الـWorker بيبعت الطلب لـRender
ويرجّع الرد زي ما هو.

## النشر (مرة واحدة)
1. حساب Cloudflare (الخطة المجانية كفاية: 100 ألف طلب في اليوم، والاستخدام
   التجاري مسموح).
2. توكن API بصلاحية **Edit Cloudflare Workers** (My Profile → API Tokens →
   Create Token → قالب «Edit Cloudflare Workers»)، ومعاه **Account ID** من
   صفحة الحساب.
3. من داخل `edge/worker`:

```bash
CLOUDFLARE_API_TOKEN=... CLOUDFLARE_ACCOUNT_ID=... npx wrangler deploy
```

العنوان بيطلع زي: `https://madar-edge-cf.<account>.workers.dev`

## لو العنوان ده مش متاح من مصر
أضف Custom Domain على نفس الحساب (Workers → madar-edge-cf → Settings →
Domains & Routes → Add custom domain) على دومين موجود على Cloudflare. ده
بيدّي عنوان ثابت زي `madar.example.com` ونفس الـWorker من غير أي كود جديد.

## تغيير السيرفر
لو السيرفر اتغيّر، عدّل `TARGET` في أول `worker.js` وانشر تاني.
