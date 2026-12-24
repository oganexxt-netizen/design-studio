/**
 * استوديو التصميم — Cloudflare Worker
 * ------------------------------------------------------------------
 * بياخد الطلب من التطبيق، بينده موديل الصور في جوجل، ويرجّع الصورة.
 * المفتاح (GEMINI_API_KEY) متخزّن هنا كـ Secret في Cloudflare،
 * وعمره ما بيوصل للصفحة اللي على الموبايل.
 *
 * Secrets / Variables المطلوبة في Cloudflare:
 *   GEMINI_API_KEY  (Secret، إجباري)  مفتاح Google AI Studio
 *   APP_TOKEN       (Secret، اختياري) لو حطيتيه، التطبيق لازم يبعته في هيدر x-app-token
 *   MODEL           (Variable، اختياري) الافتراضي gemini-nano-banana-2.1
 *   MAX_PER_DAY     (Variable، اختياري) أقصى عدد تصميمات في اليوم لكل IP، الافتراضي 60
 *   ALLOWED_ORIGIN  (Variable، اختياري) أصل الصفحة المسموح له، الافتراضي *
 */

const DEFAULT_MODEL = "gemini-nano-banana-2.1"; // أفضل موديل مقاس للعربي (96% دقة نصوص) وأرخص من Pro
const API = "https://generativelanguage.googleapis.com/v1beta/interactions";
const RATIOS = ["1:1","2:3","3:2","3:4","4:3","4:5","5:4","9:16","16:9","21:9","1:4","4:1","1:8","8:1"];
const SIZES = ["1K","2K","4K"];

// عدّاد بسيط في الذاكرة (أفضل جهد، بيتصفّر مع إعادة تشغيل الـWorker)
const hits = new Map();
function allow(ip, max) {
  const day = new Date().toISOString().slice(0, 10);
  const k = day + "|" + ip;
  const n = (hits.get(k) || 0) + 1;
  hits.set(k, n);
  if (hits.size > 5000) hits.clear();
  return n <= max;
}

function cors(env, req) {
  const allowed = (env && env.ALLOWED_ORIGIN) || "*";
  return {
    "access-control-allow-origin": allowed,
    "access-control-allow-methods": "POST, GET, OPTIONS",
    "access-control-allow-headers": "content-type, x-app-token",
    "access-control-max-age": "86400",
    "vary": "Origin"
  };
}

function json(obj, status, env, req) {
  return new Response(JSON.stringify(obj), {
    status: status || 200,
    headers: Object.assign({ "content-type": "application/json; charset=utf-8" }, cors(env, req))
  });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: cors(env, request) });
    }

    if (request.method === "GET" && (url.pathname === "/" || url.pathname === "/health")) {
      return json({ ok: true, model: env.MODEL || DEFAULT_MODEL, hasKey: Boolean(env.GEMINI_API_KEY) }, 200, env, request);
    }

    if (url.pathname !== "/generate") {
      return json({ error: "not found" }, 404, env, request);
    }
    if (request.method !== "POST") {
      return json({ error: "use POST" }, 405, env, request);
    }
    if (!env.GEMINI_API_KEY) {
      return json({ error: "المفتاح مش متظبط على السيرفر (GEMINI_API_KEY)" }, 500, env, request);
    }
    if (env.APP_TOKEN && request.headers.get("x-app-token") !== env.APP_TOKEN) {
      return json({ error: "كود الحماية غلط أو ناقص" }, 401, env, request);
    }

    const ip = request.headers.get("cf-connecting-ip") || "unknown";
    const max = parseInt(env.MAX_PER_DAY || "60", 10);
    if (!allow(ip, max)) {
      return json({ error: "وصلتي للحد اليومي (" + max + " تصميم). جرّبي بكرة." }, 429, env, request);
    }

    let body;
    try {
      body = await request.json();
    } catch (e) {
      return json({ error: "الطلب مش JSON صالح" }, 400, env, request);
    }

    const prompt = typeof body.prompt === "string" ? body.prompt.trim() : "";
    if (!prompt) return json({ error: "الوصف فاضي" }, 400, env, request);
    if (prompt.length > 4000) return json({ error: "الوصف طويل أوي (الحد 4000 حرف)" }, 400, env, request);

    const ratio = RATIOS.includes(body.aspect_ratio) ? body.aspect_ratio : "1:1";
    const size = SIZES.includes(body.image_size) ? body.image_size : "2K";
    const model = env.MODEL || DEFAULT_MODEL;

    const payload = {
      model: model,
      input: prompt,
      response_format: {
        type: "image",
        mime_type: "image/png",
        aspect_ratio: ratio,
        image_size: size
      }
    };

    let res, data;
    try {
      res = await fetch(API, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-goog-api-key": env.GEMINI_API_KEY
        },
        body: JSON.stringify(payload)
      });
      data = await res.json();
    } catch (e) {
      return json({ error: "مش قادر أوصل لجوجل: " + (e && e.message ? e.message : "خطأ شبكة") }, 502, env, request);
    }

    if (!res.ok) {
      const msg = (data && data.error && data.error.message) || ("HTTP " + res.status);
      let friendly = msg;
      if (/limit: 0|Free Tier|billing|quota/i.test(msg)) {
        friendly = "موديلات الصور في جوجل مش بتشتغل على الخطة المجانية. لازم تفعّلي الفوترة (Billing) على مشروع المفتاح من AI Studio، وبعدها التوليد هيشتغل على طول.";
      }
      return json({ error: friendly, status: res.status, detail: data }, 502, env, request);
    }

    // الصورة بترجع جوه steps[].content[] من نوع image
    let image = null, text = "";
    const steps = (data && data.steps) || [];
    for (const step of steps) {
      const content = step.content || [];
      for (const c of content) {
        if (c.type === "image" && c.data && !image) {
          image = "data:" + (c.mime_type || "image/png") + ";base64," + c.data;
        } else if (c.type === "text" && c.text) {
          text += c.text;
        }
      }
    }

    if (!image) {
      return json({ error: "الموديل رجّع رد من غير صورة", detail: data }, 502, env, request);
    }

    return json({ image: image, model: model, ratio: ratio, size: size, text: text.slice(0, 500) }, 200, env, request);
  }
};
