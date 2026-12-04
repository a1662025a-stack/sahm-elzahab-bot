import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { Resvg } from '@resvg/resvg-js';
import sharp from 'sharp';

const execFileAsync = promisify(execFile);

const {
  GROQ_API_KEY,
  TELEGRAM_BOT_TOKEN,
  TELEGRAM_CHAT_ID,
} = process.env;

function formatTodayDate() {
  const now = new Date();
  return now
    .toLocaleDateString('en-GB', {
      day: '2-digit',
      month: 'short',
      year: 'numeric',
      timeZone: 'Africa/Cairo',
    })
    .toUpperCase();
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function fetchWithRetry(url, options = {}, retries = 4, timeoutMs = 20000) {
  let lastError;
  for (let attempt = 1; attempt <= retries; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(url, {
        ...options,
        signal: controller.signal,
      });
      clearTimeout(timer);
      return res;
    } catch (err) {
      clearTimeout(timer);
      lastError = err;
      console.warn(`محاولة ${attempt} من ${retries} فشلت للرابط ${url}: ${err.message}`);
      if (attempt < retries) {
        await sleep(2000 * attempt);
      }
    }
  }
  throw lastError;
}

async function fetchSnippet(url) {
  try {
    const res = await fetchWithRetry(
      url,
      {
        headers: {
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
        },
      },
      2,
      8000
    );
    if (!res.ok) return '';
    const html = await res.text();
    return html
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 4500);
  } catch {
    return '';
  }
}

async function callGroqModel(model, prompt) {
  const res = await fetchWithRetry(
    'https://api.groq.com/openai/v1/chat/completions',
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${GROQ_API_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model,
        temperature: 0.2,
        messages: [
          {
            role: 'system',
            content: 'أنت محلل ومعد تقارير سوق معادن يخرج النتيجة بصيغة JSON فقط.',
          },
          { role: 'user', content: prompt },
        ],
      }),
    },
    3,
    20000
  );

  if (!res.ok) {
    throw new Error(`Groq API error: ${res.status}`);
  }
  return res.json();
}

async function getMarketDataWithGroq(dateStr) {
  const fallback = {
    gold_ounce_usd: '$3,718.68',
    silver_ounce_usd: '$42.50',
    gold_21_egp: 'ج.م 5,637.21',
    gold_pound_egp: 'ج.م 45,097',
    silver_pound_egp: 'ج.م 520',
    market_post:
      `📊 تحديث مباشر تطبيق سهم الذهب (${dateStr})\n\n` +
      `تشهد أسواق الذهب والفضة متابعة مستمرة مع تحركات الأونصة عالمياً وتفاعل التسعير المحلي في مصر. يُنصح بمتابعة فروق الأسعار بين السوق العالمي والمحلي قبل اتخاذ قرارات الشراء أو البيع.\n\n` +
      `🌐 الموقع: nexorastudio-eg.com\n` +
      `📢 تيليجرام ويوتيوب: @sahm_elzahab`,
  };

  if (!GROQ_API_KEY) {
    return fallback;
  }

  const [egText, globalText] = await Promise.all([
    fetchSnippet('https://market.isagha.com/prices'),
    fetchSnippet('https://www.bullionvault.com/gold-price-chart.do'),
  ]);

  const prompt = `
استخرج الأسعار التالية من النص المرفق، وإذا لم يظهر سعر معين في النص فقدر أقرب رقم منطقي حديث بالعملة المطلوبة، واكتب أيضاً منشوراً قصيراً ومهنياً باللغة العربية يوضح حركة الأسواق العالمية والمصرية للذهب والفضة:
1. gold_ounce_usd: سعر أونصة الذهب بالدولار مثل "$3,718.68"
2. silver_ounce_usd: سعر أونصة الفضة بالدولار مثل "$42.50"
3. gold_21_egp: سعر جرام الذهب عيار 21 بالجنيه المصري مثل "ج.م 5,637.21"
4. gold_pound_egp: سعر الجنيه الذهب بالجنيه المصري مثل "ج.م 45,097"
5. silver_pound_egp: سعر الجنيه الفضة بالجنيه المصري مثل "ج.م 520"
6. market_post: منشور قصير (من 4 إلى 6 أسطر) يوضح حركة الأسواق للذهب والفضة عالمياً ومحلياً في مصر بتاريخ ${dateStr} بأسلوب إخباري واضح دون مبالغة أو وعود استثمارية.

أرجع النتيجة ككائن JSON فقط بدون أي شرح أو علامات markdown.

نص الأسعار المحلية:
${egText || 'غير متاح'}

نص الأسعار العالمية:
${globalText || 'غير متاح'}
`.trim();

  try {
    let data;
    try {
      data = await callGroqModel('llama-3.3-70b-versatile', prompt);
    } catch (firstErr) {
      if (String(firstErr.message).includes('404')) {
        data = await callGroqModel('llama-3.1-8b-instant', prompt);
      } else {
        throw firstErr;
      }
    }

    const rawContent = data?.choices?.[0]?.message?.content || '';
    const jsonMatch = rawContent.match(/\{[\s\S]*\}/);
    if (!jsonMatch) return fallback;

    const parsed = JSON.parse(jsonMatch[0]);
    return {
      gold_ounce_usd: parsed.gold_ounce_usd || fallback.gold_ounce_usd,
      silver_ounce_usd: parsed.silver_ounce_usd || fallback.silver_ounce_usd,
      gold_21_egp: parsed.gold_21_egp || fallback.gold_21_egp,
      gold_pound_egp: parsed.gold_pound_egp || fallback.gold_pound_egp,
      silver_pound_egp: parsed.silver_pound_egp || fallback.silver_pound_egp,
      market_post: parsed.market_post || fallback.market_post,
    };
  } catch (err) {
    console.error('خطأ أثناء جلب البيانات من Groq:', err.message);
    return fallback;
  }
}

function escapeXml(str = '') {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function buildBottomCardSvg({ x, y, w, h, title, value }) {
  return `
    <g>
      <rect x="${x}" y="${y}" width="${w}" height="${h}" rx="18"
            fill="#151e30" fill-opacity="0.92"
            stroke="#c89d3c" stroke-opacity="0.35" stroke-width="1.5" />
      <text x="${x + w - 24}" y="${y + 42}"
            fill="#cbd5e1" font-size="21" font-weight="700"
            font-family="Amiri, Noto Sans Arabic, sans-serif"
            text-anchor="end">${escapeXml(title)}</text>
      <text x="${x + w / 2}" y="${y + 98}"
            fill="#fbbf24" font-size="31" font-weight="700"
            font-family="Amiri, Noto Sans Arabic, sans-serif"
            text-anchor="middle">${escapeXml(value)}</text>
    </g>
  `;
}

async function buildCardImage(prices, headerLabel) {
  const width = 1280;
  const height = 720;

  const bottomCards = [
    {
      x: 84,
      y: 432,
      w: 350,
      h: 130,
      title: 'الجنيه الفضة (ج.م)',
      value: prices.silver_pound_egp,
    },
    {
      x: 465,
      y: 432,
      w: 350,
      h: 130,
      title: 'الجنيه الذهب (ج.م)',
      value: prices.gold_pound_egp,
    },
    {
      x: 846,
      y: 432,
      w: 350,
      h: 130,
      title: 'عيار 21 / جرام (ج.م)',
      value: prices.gold_21_egp,
    },
  ];

  const svg = `
  <svg width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" xmlns="http://www.w3.org/2000/svg">
    <defs>
      <radialGradient id="bgGlow" cx="12%" cy="92%" r="75%">
        <stop offset="0%" stop-color="#3a2d18" />
        <stop offset="42%" stop-color="#111827" />
        <stop offset="100%" stop-color="#0a0f1a" />
      </radialGradient>
      <linearGradient id="goldBar" x1="0%" y1="0%" x2="0%" y2="100%">
        <stop offset="0%" stop-color="#fcd34d" />
        <stop offset="100%" stop-color="#d97706" />
      </linearGradient>
      <linearGradient id="ingotTop" x1="0%" y1="0%" x2="100%" y2="100%">
        <stop offset="0%" stop-color="#fbbf24" />
        <stop offset="100%" stop-color="#f59e0b" />
      </linearGradient>
      <linearGradient id="ingotSide" x1="0%" y1="0%" x2="0%" y2="100%">
        <stop offset="0%" stop-color="#b45309" />
        <stop offset="100%" stop-color="#78350f" />
      </linearGradient>
    </defs>

    <rect width="${width}" height="${height}" fill="url(#bgGlow)" />

    <rect x="40" y="32" width="${width - 80}" height="${height - 64}" rx="24"
          fill="none" stroke="#c89d3c" stroke-opacity="0.55" stroke-width="2" />

    <g transform="translate(640, 360) rotate(-22)" opacity="0.065">
      <text x="0" y="0" fill="#fbbf24" font-size="112" font-weight="700"
            font-family="Amiri, Noto Sans Arabic, sans-serif"
            text-anchor="middle">سهم الذهب</text>
    </g>

    <text x="86" y="96" fill="#94a3b8" font-size="22" font-weight="700"
          font-family="Amiri, Noto Sans Arabic, sans-serif">${escapeXml(headerLabel)}</text>

    <text x="1152" y="96" fill="#e2e8f0" font-size="26" font-weight="700"
          font-family="Amiri, Noto Sans Arabic, sans-serif" text-anchor="end">
      سهم الذهب | أسعار الذهب والفضة
    </text>
    <rect x="1168" y="68" width="6" height="34" rx="3" fill="url(#goldBar)" />

    <line x1="84" y1="126" x2="${width - 84}" y2="126"
          stroke="#c89d3c" stroke-opacity="0.28" stroke-width="1.5" />

    <g transform="translate(135, 175)">
      <polygon points="75,0 135,24 75,48 15,24" fill="url(#ingotTop)" />
      <polygon points="15,24 75,48 75,78 15,54" fill="url(#ingotSide)" />
      <polygon points="75,48 135,24 135,54 75,78" fill="#92400e" />

      <polygon points="35,76 95,100 35,124 -25,100" fill="url(#ingotTop)" />
      <polygon points="-25,100 35,124 35,154 -25,130" fill="url(#ingotSide)" />
      <polygon points="35,124 95,100 95,130 35,154" fill="#92400e" />

      <polygon points="125,76 185,100 125,124 65,100" fill="url(#ingotTop)" />
      <polygon points="65,100 125,124 125,154 65,130" fill="url(#ingotSide)" />
      <polygon points="125,124 185,100 185,130 125,154" fill="#92400e" />
    </g>

    <text x="1194" y="192" fill="#cbd5e1" font-size="24" font-weight="700"
          font-family="Amiri, Noto Sans Arabic, sans-serif" text-anchor="end">
      سعر أونصة الذهب عالمياً (دولار)
    </text>
    <text x="1194" y="262" fill="#fbbf24" font-size="56" font-weight="700"
          font-family="Amiri, Noto Sans Arabic, sans-serif" text-anchor="end">
      ${escapeXml(prices.gold_ounce_usd)}
    </text>

    <rect x="380" y="302" width="380" height="72" rx="14"
          fill="#162033" fill-opacity="0.92"
          stroke="#475569" stroke-opacity="0.55" stroke-width="1.2" />
    <text x="570" y="347" fill="#e2e8f0" font-size="22" font-weight="700"
          font-family="Amiri, Noto Sans Arabic, sans-serif" text-anchor="middle">
      تحديث مباشر تطبيق سهم الذهب
    </text>

    <rect x="782" y="302" width="414" height="72" rx="14"
          fill="#261f14" fill-opacity="0.92"
          stroke="#d97706" stroke-opacity="0.75" stroke-width="1.5" />
    <text x="1174" y="347" fill="#e2e8f0" font-size="22" font-weight="700"
          font-family="Amiri, Noto Sans Arabic, sans-serif" text-anchor="end">
      أونصة الفضة:
    </text>
    <text x="804" y="348" fill="#fbbf24" font-size="28" font-weight="700"
          font-family="Amiri, Noto Sans Arabic, sans-serif" text-anchor="start">
      ${escapeXml(prices.silver_ounce_usd)}
    </text>

    ${bottomCards.map(buildBottomCardSvg).join('\n')}

    <text x="${width / 2}" y="${height - 56}" fill="#e2e8f0" font-size="20" font-weight="700"
          font-family="Amiri, Noto Sans Arabic, sans-serif" text-anchor="middle">
      يوتيوب وتيليجرام: @sahm_elzahab  |  واتساب: سهم الذهب  |  nexorastudio-eg.com
    </text>
  </svg>
  `;

  const resvg = new Resvg(svg, {
    font: {
      loadSystemFonts: true,
      defaultFontFamily: 'Amiri',
      sansSerifFamily: 'Noto Sans Arabic',
    },
    fitTo: {
      mode: 'width',
      value: width,
    },
  });

  const pngFromResvg = resvg.render().asPng();
  return sharp(pngFromResvg).png().toBuffer();
}

async function buildMarketVideo(prices, dateStr) {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sahm-video-15s-'));

  try {
    // 3 مشاهد متتابعة (كل مشهد 5.4s مع انتقال 0.6s => 15.0 ثانية بالضبط)
    const scene1 = await buildCardImage(prices, `${dateStr} • التحديث المباشر`);
    const scene2 = await buildCardImage(prices, `${dateStr} • السوق العالمي والمحلي`);
    const scene3 = await buildCardImage(prices, `${dateStr} • سهم الذهب`);

    const img1Path = path.join(tmpDir, 'scene1.png');
    const img2Path = path.join(tmpDir, 'scene2.png');
    const img3Path = path.join(tmpDir, 'scene3.png');
    const outVideoPath = path.join(tmpDir, 'sahm-elzahab-15s.mp4');

    await Promise.all([
      fs.writeFile(img1Path, scene1),
      fs.writeFile(img2Path, scene2),
      fs.writeFile(img3Path, scene3),
    ]);

    await execFileAsync('ffmpeg', [
      '-y',
      '-loop', '1', '-t', '5.4', '-i', img1Path,
      '-loop', '1', '-t', '5.4', '-i', img2Path,
      '-loop', '1', '-t', '5.4', '-i', img3Path,
      '-filter_complex',
      [
        '[0:v]scale=1280:720,setsar=1,format=yuva420p[v0]',
        '[1:v]scale=1280:720,setsar=1,format=yuva420p[v1]',
        '[2:v]scale=1280:720,setsar=1,format=yuva420p[v2]',
        '[v0][v1]xfade=transition=fade:duration=0.6:offset=4.8[x01]',
        '[x01][v2]xfade=transition=fade:duration=0.6:offset=9.6,format=yuv420p[outv]',
      ].join(';'),
      '-map', '[outv]',
      '-t', '15',
      '-r', '25',
      '-c:v', 'libx264',
      '-preset', 'veryfast',
      '-crf', '23',
      '-movflags', '+faststart',
      outVideoPath,
    ]);

    return await fs.readFile(outVideoPath);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
}

async function sendVideoToTelegram(videoBuffer, captionText) {
  if (!TELEGRAM_BOT_TOKEN || !TELEGRAM_CHAT_ID) {
    await fs.writeFile('sahm-elzahab-15s.mp4', videoBuffer);
    return;
  }

  const safeCaption = String(captionText || '').slice(0, 1020);
  const formData = new FormData();
  formData.append('chat_id', TELEGRAM_CHAT_ID);
  formData.append('caption', safeCaption);
  formData.append('supports_streaming', 'true');
  formData.append(
    'video',
    new Blob([videoBuffer], { type: 'video/mp4' }),
    'sahm-elzahab-15s.mp4'
  );

  const res = await fetchWithRetry(
    `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendVideo`,
    {
      method: 'POST',
      body: formData,
    },
    4,
    30000
  );

  const result = await res.json();
  if (!result.ok) {
    throw new Error(`Telegram sendVideo error: ${JSON.stringify(result)}`);
  }
}

async function main() {
  const dateStr = formatTodayDate();
  const data = await getMarketDataWithGroq(dateStr);
  const videoBuffer = await buildMarketVideo(data, dateStr);
  await sendVideoToTelegram(videoBuffer, data.market_post);
  console.log('تم إنشاء فيديو 15 ثانية ونشر تقرير حركة السوق بنجاح.');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
