const express = require('express');
const path = require('path');
const { chromium } = require('playwright');

const app = express();
const PORT = process.env.PORT || 3000;
const IS_HEADLESS = process.env.HEADLESS !== 'false';

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

let browserInstance = null;

async function getBrowser() {
  if (!browserInstance || !browserInstance.isConnected()) {
    browserInstance = await chromium.launch({
      headless: IS_HEADLESS,
      args: [
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-dev-shm-usage',
        '--disable-gpu',
        '--disable-software-rasterizer',
        '--disable-extensions',
        '--disable-background-networking',
        '--disable-default-apps',
        '--disable-sync',
        '--no-first-run',
        '--no-zygote',
        '--renderer-process-limit=1',
        '--js-flags=--max-old-space-size=256',
        '--lang=ar-EG'
      ]
    });
  }
  return browserInstance;
}

async function createLightPage(context) {
  const page = await context.newPage();
  await page.route('**/*', (route) => {
    const type = route.request().resourceType();
    if (['image', 'media', 'font', 'stylesheet'].includes(type)) {
      return route.abort();
    }
    return route.continue();
  });
  return page;
}

// 1. OpenStreetMap (Arabic)
async function fetchOSM(lat, lng) {
  try {
    const url = `https://nominatim.openstreetmap.org/reverse?format=jsonv2&lat=${lat}&lon=${lng}&accept-language=ar`;
    const res = await fetch(url, {
      headers: {
        'User-Agent': 'MapsComparatorWebApp/1.0',
        'Accept-Language': 'ar'
      }
    });
    if (!res.ok) return `HTTP Error: ${res.status}`;
    const data = await res.json();
    return data.display_name || 'Address not found';
  } catch (err) {
    return `Error: ${err.message}`;
  }
}

// 2. Google Maps (Arabic)
async function fetchGoogleMaps(context, lat, lng) {
  const page = await createLightPage(context);
  try {
    const url = `https://www.google.com/maps/place/${lat},${lng}?hl=ar`;
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 25000 });

    // تخطي شاشة الكوكيز لو ظهرت على سيرفرات Render
    if (page.url().includes('consent.google.com')) {
      await page.locator('form button').last().click().catch(() => {});
      await page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 10000 }).catch(() => {});
    }

    await page.waitForSelector('button[data-item-id="address"], button[data-item-id="laddress"], h1.DUwDvf', {
      timeout: 12000
    }).catch(() => {});

    await page.waitForTimeout(1500);

    const result = await page.evaluate(() => {
      const clean = (txt) => (txt ? txt.replace(/[\uE000-\uF8FF]/g, '').replace(/\s+/g, ' ').trim() : '');

      const title = clean(document.querySelector('h1.DUwDvf')?.innerText);
      const addrBtn = clean(
        document.querySelector('button[data-item-id="address"]')?.innerText ||
        document.querySelector('button[data-item-id="laddress"]')?.innerText
      );
      const plusCode = clean(document.querySelector('button[data-item-id="oloc"]')?.innerText);
      const fallbackText = clean(document.querySelector('.DkEaL')?.innerText);

      const isCoordsOnly = /^[\d.,°'"\sNSEW+-]+$/.test(title);
      const parts = [];
      if (title && !isCoordsOnly) parts.push(title);
      if (addrBtn) parts.push(addrBtn);
      else if (fallbackText) parts.push(fallbackText);
      else if (plusCode) parts.push(plusCode);

      return parts.join(' - ') || 'Address not found';
    });

    return result;
  } catch (err) {
    return `Error: ${err.message}`;
  } finally {
    await page.close();
  }
}

// 3. Apple Maps Web (Arabic)
async function fetchAppleMaps(context, lat, lng) {
  const page = await createLightPage(context);
  try {
    const url = `https://maps.apple.com/place?coordinate=${lat},${lng}`;
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 25000 });

    await page.waitForTimeout(4000);

    const result = await page.evaluate(() => {
      const clean = (txt) =>
        txt
          ? txt
              .replace(/^(Address|العنوان)\s*[:：]?\s*/i, '')
              .replace(/\s+/g, ' ')
              .trim()
          : '';

      const selectors = [
        '[class*="Address"]',
        '[class*="address"]',
        '[class*="PlaceCard"] h1',
        '[class*="PlaceHeader"] h1',
        'section address',
        'h1'
      ];

      const collected = new Set();
      for (const sel of selectors) {
        document.querySelectorAll(sel).forEach((el) => {
          const t = clean(el.innerText);
          if (t && t.length > 3 && !/Apple Maps|خرائط Apple/i.test(t)) {
            collected.add(t);
          }
        });
      }

      if (collected.size > 0) {
        return Array.from(collected).slice(0, 2).join(' - ');
      }

      const metaTitle = clean(document.title).replace(/\s*[-–|]\s*(Apple Maps|خرائط Apple).*/i, '');
      return metaTitle || 'Address not found';
    });

    return result;
  } catch (err) {
    return `Error: ${err.message}`;
  } finally {
    await page.close();
  }
}

app.post('/api/lookup', async (req, res) => {
  const { lat, lng } = req.body;
  if (lat === undefined || lng === undefined || isNaN(lat) || isNaN(lng)) {
    return res.status(400).json({ error: 'Invalid coordinates' });
  }

  let context;
  try {
    const browser = await getBrowser();
    context = await browser.newContext({
      locale: 'ar-EG',
      extraHTTPHeaders: { 'Accept-Language': 'ar-EG,ar;q=0.9,en;q=0.5' },
      userAgent:
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
    });

    // تشغيل OSM مع Google بالتتابع لتوفير الرامات
    const [osm, google] = await Promise.all([
      fetchOSM(lat, lng),
      fetchGoogleMaps(context, lat, lng)
    ]);
    const apple = await fetchAppleMaps(context, lat, lng);

    res.json({ lat, lng, google, apple, osm });
  } catch (err) {
    res.status(500).json({ error: err.message });
  } finally {
    if (context) await context.close();
  }
});

process.on('SIGINT', async () => {
  if (browserInstance) await browserInstance.close();
  process.exit(0);
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`Server is running on port ${PORT}`);
});