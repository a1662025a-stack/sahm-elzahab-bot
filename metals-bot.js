import sharp from 'sharp';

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

async function fetchSnippet(url) {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    const res = await fetch(url, {
      signal: controller.signal,
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
      },
    });
    clearTimeout(timer);
    if (!res.ok) return '';
    const html = await res.text();
    // تنظيف وسوم HTML وأخذ نص مختصر لتقليل استهلاك التوكنز في Groq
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

async function getMetalsPricesWithGroq() {
  const fallback = {
    gold_ounce_usd: '$2,750.00',
    silver_ounce_usd: '$31.50',
    gold_pound_egp: 'ج.م 30,400',
    gold_21_egp: 'ج.م 3,800',
    silver_pound_egp: 'ج.م 430',
  };

  if (!GROQ_API_KEY) {
    console.warn('GROQ_API_KEY غير موجود، سيتم استخدام القيم الافتراضية.');
    return fallback;
  }

  const [egText, globalText] = await Promise.all([
    fetchSnippet('https://market.isagha.com/prices'),
    fetchSnippet('https://www.bullionvault.com/gold-price-chart.do'),
  ]);

  const prompt = `
استخرج الأسعار التالية بدقة من النص المرفق، وإذا لم يظهر سعر معين في النص فقدر أقرب رقم منطقي حديث بالعملة المطلوبة:
1. سعر أونصة الذهب بالدولار (gold_ounce_usd) مثال: "$2,750.00"
2. سعر أونصة الفضة بالدولار (silver_ounce_usd) مثال: "$31.50"
3. سعر الجنيه الذهب بالجنيه المصري (gold_pound_egp) مثال: "ج.م 30,400"
4. سعر جرام الذهب عيار 21 بالجنيه المصري (gold_21_egp) مثال: "ج.م 3,800"
5. سعر الجنيه الفضة بالجنيه المصري (silver_pound_egp) مثال: "ج.م 430"

أرجع النتيجة ككائن JSON فقط بدون أي شرح أو علامات markdown.

نص الأسعار المحلية:
${egText || 'غير متاح'}

نص الأسعار العالمية:
${globalText || 'غير متاح'}
`.trim();

  try {
    const res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${GROQ_API_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: 'llama-3.3-70b-versatile',
        temperature: 0.1,
        messages: [
          {
            role: 'system',
            content: 'أنت مساعد دقيق يخرج بيانات مالية بصيغة JSON فقط.',
          },
          { role: 'user', content: prompt },
        ],
      }),
    });

    if (!res.ok) {
      throw new Error(`Groq API error: ${res.status}`);
    }

    const data = await res.json();
    const rawContent = data?.choices?.[0]?.message?.content || '';
    const jsonMatch = rawContent.match(/\{[\s\S]*\}/);
    if (!jsonMatch) return fallback;

    const parsed = JSON.parse(jsonMatch[0]);
    return {
      gold_ounce_usd: parsed.gold_ounce_usd || fallback.gold_ounce_usd,
      silver_ounce_usd: parsed.silver_ounce_usd || fallback.silver_ounce_usd,
      gold_pound_egp: parsed.gold_pound_egp || fallback.gold_pound_egp,
      gold_21_egp: parsed.gold_21_egp || fallback.gold_21_egp,
      silver_pound_egp: parsed.silver_pound_egp || fallback.silver_pound_egp,
    };
  } catch (err) {
    console.error('خطأ أثناء جلب الأسعار من Groq:', err.message);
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

async function buildCardImage(prices, dateStr) {
  const width = 1280;
  const height = 720;

  const boxes = [
    { label: 'أونصة الذهب (USD)', value: prices.gold_ounce_usd, x: 660, y: 235 },
    { label: 'عيار 21 ذهب (EGP)', value: prices.gold_21_egp, x: 110, y: 235 },
    { label: 'أونصة الفضة (USD)', value: prices.silver_ounce_usd, x: 660, y: 345 },
    { label: 'الجنيه الذهب (EGP)', value: prices.gold_pound_egp, x: 110, y: 345 },
    { label: 'الجنيه الفضة (EGP)', value: prices.silver_pound_egp, x: 660, y: 455 },
  ];

  const boxesSvg = boxes
    .map(
      (b) => `
      <g>
        <rect x="${b.x}" y="${b.y}" width="510" height="82" rx="16"
              fill="#1b2436" fill-opacity="0.85"
              stroke="#334155" stroke-width="1.5" />
        <text x="${b.x + 24}" y="${b.y + 50}"
              fill="#fbbf24" font-size="28" font-weight="700"
              font-family="Noto Sans Arabic, Amiri, sans-serif"
              text-anchor="start">${escapeXml(b.value)}</text>
        <text x="${b.x + 486}" y="${b.y + 50}"
              fill="#f8fafc" font-size="25" font-weight="700"
              font-family="Noto Sans Arabic, Amiri, sans-serif"
              text-anchor="end">${escapeXml(b.label)}</text>
      </g>
    `
    )
    .join('\n');

  const svg = `
  <svg width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" xmlns="http://www.w3.org/2000/svg">
    <defs>
      <linearGradient id="bgGrad" x1="0%" y1="100%" x2="100%" y2="0%">
        <stop offset="0%" stop-color="#2b2419" />
        <stop offset="40%" stop-color="#111724" />
        <stop offset="100%" stop-color="#0b101b" />
      </linearGradient>
      <linearGradient id="goldBar" x1="0%" y1="0%" x2="0%" y2="100%">
        <stop offset="0%" stop-color="#fbbf24" />
        <stop offset="100%" stop-color="#d97706" />
      </linearGradient>
    </defs>

    <!-- الخلفية الكحلية المائلة للذهبي في الأسفل يسار -->
    <rect width="${width}" height="${height}" fill="url(#bgGrad)" />

    <!-- الإطار الذهبي الخارجي -->
    <rect x="42" y="34" width="${width - 84}" height="${height - 68}" rx="24"
          fill="none" stroke="#c89d3c" stroke-opacity="0.55" stroke-width="2" />

    <!-- شريط العنوان العلوي -->
    <text x="90" y="102" fill="#94a3b8" font-size="22" font-weight="600"
          font-family="Noto Sans Arabic, sans-serif">${escapeXml(dateStr)}</text>

    <text x="1150" y="102" fill="#e2e8f0" font-size="25" font-weight="700"
          font-family="Noto Sans Arabic, Amiri, sans-serif" text-anchor="end">
      نشرة الذهب والفضة | السوق العالمي والمصري
    </text>
    <rect x="1166" y="74" width="6" height="34" rx="3" fill="url(#goldBar)" />

    <!-- خط فاصل علوي -->
    <line x1="90" y1="132" x2="${width - 90}" y2="132"
          stroke="#c89d3c" stroke-opacity="0.3" stroke-width="1.5" />

    <!-- العنوان الفرعي -->
    <text x="1170" y="192" fill="#f59e0b" font-size="34" font-weight="800"
          font-family="Noto Sans Arabic, Amiri, sans-serif" text-anchor="end">
      أسعار الذهب والفضة الآن
    </text>

    <!-- مربعات الأسعار -->
    ${boxesSvg}

    <!-- التذييل -->
    <text x="${width / 2}" y="${height - 56}" fill="#eab308" font-size="22" font-weight="700"
          font-family="Noto Sans Arabic, sans-serif" text-anchor="middle">
      @sahm_elzahab
    </text>
  </svg>
  `;

  return sharp(Buffer.from(svg)).png().toBuffer();
}

async function sendToTelegram(imageBuffer, caption) {
  if (!TELEGRAM_BOT_TOKEN || !TELEGRAM_CHAT_ID) {
    console.warn('بيانات تليجرام غير مكتملة، تم حفظ الصورة محلياً فقط باسم card.png');
    await sharp(imageBuffer).toFile('card.png');
    return;
  }

  const formData = new FormData();
  formData.append('chat_id', TELEGRAM_CHAT_ID);
  formData.append('caption', caption);
  formData.append(
    'photo',
    new Blob([imageBuffer], { type: 'image/png' }),
    'metals-card.png'
  );

  const res = await fetch(
    `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendPhoto`,
    {
      method: 'POST',
      body: formData,
    }
  );

  const result = await res.json();
  if (!result.ok) {
    throw new Error(`Telegram error: ${JSON.stringify(result)}`);
  }
}

async function main() {
  const dateStr = formatTodayDate();
  const prices = await getMetalsPricesWithGroq();
  const imageBuffer = await buildCardImage(prices, dateStr);
  await sendToTelegram(
    imageBuffer,
    `📊 نشرة أسعار الذهب والفضة — ${dateStr}`
  );
  console.log('تم إنشاء البطاقة وإرسالها بنجاح.');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
