const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');
const dns = require('node:dns').promises;
const net = require('node:net');
const { parseRawText, extractAddressParts, cleanPhone, normalizeUrl } = require('./cardParser');

const PY_CRAWLER_PATH = path.join(__dirname, 'py_crawler.py');

function findPythonExecutable() {
  const localAppData = process.env.LOCALAPPDATA || '';
  const candidates = [
    path.join(localAppData, 'Programs', 'Python', 'Python313', 'python.exe'),
    path.join(localAppData, 'Programs', 'Python', 'Python312', 'python.exe'),
    path.join(localAppData, 'Programs', 'Python', 'Python311', 'python.exe'),
    'C:\\Program Files\\Python313\\python.exe',
    'C:\\Program Files\\Python312\\python.exe',
    'C:\\Program Files\\Python311\\python.exe',
    'C:\\Python312\\python.exe',
  ];
  for (const p of candidates) {
    if (p && fs.existsSync(p)) return p;
  }
  return null;
}

function runPythonCrawler(urlStr) {
  return new Promise((resolve, reject) => {
    const pyExe = findPythonExecutable();
    if (!pyExe || !fs.existsSync(PY_CRAWLER_PATH)) {
      return resolve(null);
    }
    execFile(
      pyExe,
      [PY_CRAWLER_PATH, urlStr],
      { timeout: 15000, maxBuffer: 4 * 1024 * 1024, windowsHide: true },
      (err, stdout) => {
        const out = String(stdout || '').trim();
        if (out) {
          try {
            const parsed = JSON.parse(out);
            if (parsed.error) return reject(new Error(parsed.error));
            return resolve(parsed);
          } catch {
            // Fall through
          }
        }
        if (err) return reject(err);
        resolve(null);
      }
    );
  });
}

const CHROME_PATHS = [
  process.env.CHROME_PATH,
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
];

function findBrowserExecutable() {
  return CHROME_PATHS.find((p) => p && fs.existsSync(p)) || null;
}

function isPrivateIp(ip) {
  if (!ip) return true;
  const normalized = ip.replace(/^::ffff:/i, '');
  if (net.isIPv4(normalized)) {
    const parts = normalized.split('.').map(Number);
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a >= 224) return true;
    return false;
  }
  if (net.isIPv6(normalized)) {
    const low = normalized.toLowerCase();
    if (low === '::' || low === '::1') return true;
    if (low.startsWith('fc') || low.startsWith('fd') || low.startsWith('fe80')) return true;
    return false;
  }
  return true;
}

async function assertSafePublicUrl(urlStr) {
  const parsed = new URL(urlStr);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Only HTTP/HTTPS URLs can be crawled');
  }
  const hostname = parsed.hostname;
  if (!hostname || hostname.toLowerCase() === 'localhost') {
    throw new Error('Localhost URLs cannot be crawled');
  }
  if (net.isIP(hostname)) {
    if (isPrivateIp(hostname)) throw new Error('Private network IP addresses cannot be crawled');
    return parsed;
  }
  const records = await dns.lookup(hostname, { all: true });
  if (!records || records.length === 0 || records.some((r) => isPrivateIp(r.address))) {
    throw new Error('URL resolves to a restricted or private address');
  }
  return parsed;
}

function decodeHtmlEntities(str) {
  return String(str || '')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&nbsp;/gi, ' ');
}

function extractMeta(html, key) {
  const regex = new RegExp(
    `<meta[^>]+(?:name|property)=["']${key}["'][^>]+content=["']([^"']+)["']|<meta[^>]+content=["']([^"']+)["'][^>]+(?:name|property)=["']${key}["']`,
    'i'
  );
  const m = html.match(regex);
  return m ? decodeHtmlEntities((m[1] || m[2] || '').trim()) : '';
}

function extractJsonLd(html) {
  const fields = {};
  const scriptRegex = /<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let match;
  while ((match = scriptRegex.exec(html)) !== null) {
    try {
      const data = JSON.parse(match[1].trim());
      const items = Array.isArray(data) ? data : (Array.isArray(data?.['@graph']) ? data['@graph'] : [data]);
      for (const item of items) {
        if (!item || typeof item !== 'object') continue;
        const type = String(item['@type'] || '');

        const contactPoints = Array.isArray(item.contactPoint)
          ? item.contactPoint
          : (item.contactPoint ? [item.contactPoint] : []);

        for (const cp of contactPoints) {
          if (cp?.telephone && !fields.mobile) fields.mobile = cleanPhone(String(cp.telephone));
          if (cp?.email && !fields.email) fields.email = String(cp.email).toLowerCase();
        }

        if (/Person/i.test(type)) {
          if (item.name && !fields.contactName) fields.contactName = String(item.name);
          if (item.jobTitle && !fields.designation) fields.designation = String(item.jobTitle);
          if (item.worksFor?.name && !fields.companyName) fields.companyName = String(item.worksFor.name);
          if (item.telephone && !fields.mobile) fields.mobile = cleanPhone(String(item.telephone));
          if (item.email && !fields.email) fields.email = String(item.email).toLowerCase();
          if (item.url && !fields.website) fields.website = normalizeUrl(String(item.url));
        } else if (/Organization|LocalBusiness|Corporation|ProfessionalService|Store|MedicalBusiness/i.test(type)) {
          if (item.name && !fields.companyName) fields.companyName = String(item.name);
          if (item.telephone && !fields.mobile) fields.mobile = cleanPhone(String(item.telephone));
          if (item.email && !fields.email) fields.email = String(item.email).toLowerCase();
          if (item.url && !fields.website) fields.website = normalizeUrl(String(item.url));
          if (item.address && !fields.address) {
            if (typeof item.address === 'string') {
              fields.address = item.address.trim();
            } else if (typeof item.address === 'object') {
              const addrParts = [
                item.address.streetAddress,
                item.address.addressLocality,
                item.address.addressRegion,
                item.address.postalCode,
                item.address.addressCountry,
              ].filter(Boolean);
              if (addrParts.length) fields.address = addrParts.join(', ');
            }
          }
        }
      }
    } catch {
      // Ignore malformed JSON-LD
    }
  }
  return fields;
}

const GENERIC_HEADINGS = /^(?:contact\s*us|about\s*us|home|welcome|connect|get\s*in\s*touch|page\s*not\s*found|404|services|products)$/i;

function cleanTitleText(raw) {
  return String(raw || '')
    .replace(/^(?:404\s*[-–|:]\s*)?(?:page\s*not\s*found\s*[-–|:]?\s*)/i, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function stripTagsToLines(fragment) {
  return decodeHtmlEntities(
    String(fragment || '')
      .replace(/<script[\s\S]*?<\/script>/gi, '\n')
      .replace(/<style[\s\S]*?<\/style>/gi, '\n')
      .replace(/<noscript[\s\S]*?<\/noscript>/gi, '\n')
      .replace(/<svg[\s\S]*?<\/svg>/gi, ' ')
      .replace(/<nav[\s\S]*?<\/nav>/gi, '\n')
      .replace(/<button[\s\S]*?<\/button>/gi, '\n')
      .replace(/<\/(?:p|div|li|h[1-6]|tr|br|section|article|header|footer|address|span)[^>]*>/gi, '\n')
      .replace(/<[^>]+>/g, ' ')
      .replace(/[ \t]+/g, ' ')
      .replace(/\n\s*\n+/g, '\n')
  ).trim();
}

function pickBestEmail(emails) {
  if (!emails.length) return '';
  const priorityPrefixes = ['contact@', 'info@', 'hello@', 'sales@', 'enquiry@', 'inquiry@', 'support@', 'office@'];
  for (const prefix of priorityPrefixes) {
    const match = emails.find((e) => e.startsWith(prefix));
    if (match) return match;
  }
  const nonHr = emails.find((e) => !/^(?:hr|careers?|jobs?|noreply|no-reply|donotreply)@/i.test(e));
  return nonHr || emails[0];
}

function discoverContactLinks(html, baseUrl) {
  const links = new Set();
  const hrefRegex = /href=["']([^"']+)["']/gi;
  let m;
  while ((m = hrefRegex.exec(html)) !== null) {
    const href = m[1].trim();
    if (/contact|reach|get-in-touch|about|connect/i.test(href) && !href.startsWith('#') && !href.startsWith('mailto:') && !href.startsWith('tel:')) {
      try {
        const resolved = new URL(href, baseUrl);
        if (resolved.origin === new URL(baseUrl).origin) {
          links.add(resolved.toString());
        }
      } catch {
        // Ignore invalid relative URL
      }
    }
  }
  return Array.from(links).slice(0, 4);
}

// A page title's first part is taken as a person only when it reads like a name: 2 to 4 words of
// letters, each capitalised ("Ravi Kumar", "Dr. A. Shah"), not a brand like "E-Mess" or "Acme123".
function looksLikePersonName(s) {
  const words = String(s || '').trim().split(/\s+/);
  return words.length >= 2 && words.length <= 4 && words.every((w) => /^[A-Z][A-Za-z.']*$/.test(w));
}

// An "Address: ..." line in the footer or page text is the site's own statement of where it is, and
// beats whatever address-like line the generic parser finds first (often the meta description).
function labelledAddress(...texts) {
  for (const t of texts) {
    const m = String(t || '').match(/^\s*(?:address|office|location|addr\.?)\s*[:\-]\s*(.{8,200})$/im);
    if (m) return m[1].trim();
  }
  return '';
}

function extractHtmlCardFields(html, pageUrl, renderedInnerText = '') {
  const jsonLd = extractJsonLd(html);

  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const pageTitle = cleanTitleText(titleMatch ? decodeHtmlEntities(titleMatch[1]) : '');
  const ogTitle = cleanTitleText(extractMeta(html, 'og:title'));
  const ogSite = cleanTitleText(extractMeta(html, 'og:site_name'));
  const metaDesc = extractMeta(html, 'og:description') || extractMeta(html, 'description');

  // Extract explicit mailto:, tel:, wa.me, microdata, <address>, and <footer>
  const mailtoMatches = [...html.matchAll(/mailto:([a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})/gi)]
    .map((m) => m[1].toLowerCase())
    .filter((e) => !e.startsWith('noreply@') && !e.startsWith('no-reply@'));
  const telMatches = [...html.matchAll(/tel:(\+?[\d\s\-()]{7,18})/gi)]
    .map((m) => cleanPhone(m[1]))
    .filter(Boolean);
  const waMatch = html.match(/(?:wa\.me\/|whatsapp\.com\/send\?phone=)(\+?\d{7,15})/i);
  const vcfMatch = html.match(/href=["']([^"']+\.vcf(?:\?[^"']*)?)["']/i);
  const microPhone = html.match(/itemprop=["']telephone["'][^>]*>([^<]+)</i)?.[1]?.trim() || '';
  const microEmail = html.match(/itemprop=["']email["'][^>]*>([^<]+)</i)?.[1]?.trim() || '';
  const microName = html.match(/itemprop=["']name["'][^>]*>([^<]+)</i)?.[1]?.trim() || '';

  const addressTags = [...html.matchAll(/<address[^>]*>([\s\S]*?)<\/address>/gi)]
    .map((m) => stripTagsToLines(m[1]).replace(/\n+/g, ', '))
    .filter((t) => t.length >= 8);

  const footerTags = [...html.matchAll(/<footer[^>]*>([\s\S]*?)<\/footer>/gi)]
    .map((m) => stripTagsToLines(m[1]))
    .join('\n');

  const visibleText = renderedInnerText
    ? renderedInnerText.trim()
    : stripTagsToLines(html);

  // Put title, meta, <address>, and <footer> FIRST so they are never truncated out by long page copy
  const combinedText = [
    ogTitle || pageTitle,
    metaDesc,
    addressTags.join('\n'),
    footerTags,
    visibleText.slice(0, 10000),
  ]
    .filter(Boolean)
    .join('\n');

  const bodyParsed = parseRawText(combinedText);

  const hasExplicitNameLabel = /^(?:name|contact(?:\s*person)?|full\s*name)\s*[:=-]/im.test(combinedText);
  const hasExplicitDesigLabel = /^(?:designation|title|role|position|job\s*title)\s*[:=-]/im.test(combinedText);

  const merged = {
    companyName: jsonLd.companyName || ogSite || bodyParsed.companyName || (microName && !GENERIC_HEADINGS.test(microName) ? microName : '') || '',
    contactName: jsonLd.contactName || (hasExplicitNameLabel ? bodyParsed.contactName : '') || '',
    mobile: jsonLd.mobile || telMatches[0] || cleanPhone(microPhone) || (waMatch ? cleanPhone(waMatch[1]) : '') || bodyParsed.mobile || '',
    email: jsonLd.email || pickBestEmail(mailtoMatches) || (microEmail.includes('@') ? microEmail.toLowerCase() : '') || bodyParsed.email || '',
    designation: jsonLd.designation || (hasExplicitDesigLabel ? bodyParsed.designation : '') || '',
    website: jsonLd.website || pageUrl,
    address: jsonLd.address || addressTags[0] || labelledAddress(footerTags, visibleText) || bodyParsed.address || '',
  };

  const titleCandidate = ogTitle || pageTitle;
  if (titleCandidate) {
    // A hyphen splits the title only with spaces round it, so "E-Mess - Mess System" stays "E-Mess".
    const parts = titleCandidate.split(/\s*[|•]\s*|\s+[-–]\s+|\s*–\s*/).map((s) => s.trim()).filter(Boolean);
    if (parts.length >= 2) {
      if (!merged.contactName && !GENERIC_HEADINGS.test(parts[0]) && looksLikePersonName(parts[0])) {
        merged.contactName = parts[0];
      }
      if (!merged.companyName || GENERIC_HEADINGS.test(merged.companyName)) {
        merged.companyName = parts[parts.length - 1];
      }
    } else if ((!merged.companyName || GENERIC_HEADINGS.test(merged.companyName)) && !GENERIC_HEADINGS.test(titleCandidate)) {
      merged.companyName = titleCandidate;
    }
  }

  if (merged.contactName && (GENERIC_HEADINGS.test(merged.contactName) ||
      (merged.companyName && merged.contactName.toLowerCase() === merged.companyName.toLowerCase()))) {
    merged.contactName = '';
  }

  extractAddressParts(merged);
  return {
    fields: merged,
    visibleTextLength: visibleText.length,
    visibleSnippet: combinedText.slice(0, 1200),
    vcfUrl: vcfMatch ? new URL(vcfMatch[1], pageUrl).toString() : null,
    contactLinks: discoverContactLinks(html, pageUrl),
  };
}

function hasCaptchaChallenge(html) {
  const lower = String(html || '').toLowerCase();
  return (
    lower.includes('cf-turnstile') ||
    lower.includes('just a moment...') ||
    lower.includes('g-recaptcha') ||
    lower.includes('hcaptcha.com')
  );
}

async function renderWithHeadlessBrowser(urlStr) {
  const executablePath = findBrowserExecutable();
  if (!executablePath) return null;

  let chromium;
  try {
    ({ chromium } = require('playwright-core'));
  } catch {
    return null;
  }

  let browser;
  try {
    browser = await chromium.launch({
      executablePath,
      headless: true,
      args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
    });
    const context = await browser.newContext({
      userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    });
    const page = await context.newPage();

    // Block requests to private/loopback IPs and heavy media/fonts for speed & SSRF safety
    await page.route('**/*', async (route) => {
      const req = route.request();
      const type = req.resourceType();
      if (type === 'image' || type === 'media' || type === 'font') {
        return route.abort();
      }
      try {
        await assertSafePublicUrl(req.url());
        return route.continue();
      } catch {
        return route.abort();
      }
    });

    const response = await page.goto(urlStr, { waitUntil: 'domcontentloaded', timeout: 9000 });
    await page.waitForLoadState('networkidle', { timeout: 3500 }).catch(() => {});

    const html = await page.content();
    if (hasCaptchaChallenge(html)) {
      throw new Error('Target site is protected by a CAPTCHA / anti-bot challenge');
    }
    const innerText = await page.evaluate(() => document.body?.innerText || '');
    return {
      status: response ? response.status() : 200,
      finalUrl: page.url(),
      html,
      innerText,
    };
  } finally {
    if (browser) {
      await browser.close().catch(() => {});
    }
  }
}

async function fetchUrlText(urlStr, allowNotFoundHtml = true) {
  const resp = await fetch(urlStr, {
    method: 'GET',
    redirect: 'follow',
    signal: AbortSignal.timeout(8000),
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      'Accept-Language': 'en-US,en;q=0.9',
      Accept: 'text/vcard, text/x-vcard, text/html, application/xhtml+xml, application/json, text/plain;q=0.9',
    },
  });
  const contentType = (resp.headers.get('content-type') || '').toLowerCase();
  if (!resp.ok && !(allowNotFoundHtml && contentType.includes('text/html'))) {
    throw new Error(`Target URL returned HTTP ${resp.status}`);
  }
  const buf = await resp.arrayBuffer();
  const maxBytes = 2 * 1024 * 1024;
  const body = buf.byteLength > maxBytes
    ? Buffer.from(buf.slice(0, maxBytes)).toString('utf8')
    : Buffer.from(buf).toString('utf8');
  return {
    status: resp.status,
    contentType,
    finalUrl: resp.url || urlStr,
    body,
  };
}

function mergeFields(target, source, { preferSource = false } = {}) {
  for (const key of ['companyName', 'contactName', 'mobile', 'email', 'designation', 'address']) {
    if (source[key] && (preferSource || !target[key])) {
      target[key] = source[key];
    }
  }
}

async function crawlQrUrl(rawUrl, options = {}) {
  const normalized = normalizeUrl(rawUrl);
  if (!options.skipSsrfCheck) {
    await assertSafePublicUrl(normalized);
  }

  // Prefer Python built-in standard-library crawler (urllib + html.parser) when available
  if (!options.fetchImpl && !options.disablePython) {
    try {
      const pyRes = await runPythonCrawler(normalized);
      if (pyRes && pyRes.crawled && pyRes.fields) {
        const f = pyRes.fields;
        const hasCore = Boolean(f.companyName && f.mobile && f.email && f.address);
        const looksSpa = !hasCore && (Number(pyRes.visibleLength || 0) < 250 || (!f.mobile && !f.email && !f.address));

        if (looksSpa && !options.disableBrowser) {
          try {
            const rendered = await renderWithHeadlessBrowser(pyRes.finalUrl || normalized);
            if (rendered && rendered.innerText.length > 100) {
              const renderedParsed = extractHtmlCardFields(rendered.html, rendered.finalUrl, rendered.innerText);
              mergeFields(f, renderedParsed.fields, { preferSource: Number(pyRes.visibleLength || 0) < 250 });
              pyRes.sourceType = 'python_plus_rendered_html';
            }
          } catch (err) {
            if (String(err.message).includes('CAPTCHA')) throw err;
          }
        }
        extractAddressParts(pyRes.fields);
        return pyRes;
      }
    } catch (err) {
      if (String(err.message).includes('CAPTCHA') || String(err.message).includes('restricted') || String(err.message).includes('Private')) {
        throw err;
      }
      // Otherwise fall through to Node/Browser fallback
    }
  }

  const readTarget = async (targetUrl) => {
    if (options.fetchImpl) {
      const r = await options.fetchImpl(targetUrl);
      if (r && typeof r.text === 'function') {
        if (!r.ok && r.status !== 404) throw new Error(`Target URL returned HTTP ${r.status}`);
        return {
          status: r.status || 200,
          contentType: (r.headers?.get('content-type') || '').toLowerCase(),
          finalUrl: r.url || targetUrl,
          body: await r.text(),
        };
      }
      return r;
    }
    return fetchUrlText(targetUrl);
  };

  let primaryResp;
  let usedBrowser = false;
  let renderedInnerText = '';

  try {
    primaryResp = await readTarget(normalized);
  } catch (err) {
    // If static fetch failed (e.g. 403/503 JS challenge), try headless browser render
    if (!options.fetchImpl && !options.disableBrowser) {
      const rendered = await renderWithHeadlessBrowser(normalized);
      if (rendered) {
        primaryResp = {
          status: rendered.status,
          contentType: 'text/html',
          finalUrl: rendered.finalUrl,
          body: rendered.html,
        };
        renderedInnerText = rendered.innerText;
        usedBrowser = true;
      } else {
        throw err;
      }
    } else {
      throw err;
    }
  }

  const { status, contentType, finalUrl, body } = primaryResp;

  if (hasCaptchaChallenge(body)) {
    throw new Error('Target site is protected by a CAPTCHA / anti-bot challenge');
  }

  // 1. Direct vCard / .vcf response
  if (contentType.includes('vcard') || /BEGIN:VCARD/i.test(body)) {
    const fields = parseRawText(body);
    if (!fields.website) fields.website = finalUrl;
    return {
      crawled: true,
      sourceType: 'vcard_url',
      finalUrl,
      extractedText: body.slice(0, 1500),
      fields,
    };
  }

  // 2. JSON response
  if (contentType.includes('application/json') || body.trim().startsWith('{')) {
    const fields = parseRawText(body);
    if (!fields.website) fields.website = finalUrl;
    return {
      crawled: true,
      sourceType: 'json_url',
      finalUrl,
      extractedText: body.slice(0, 1500),
      fields,
    };
  }

  // 3. HTML digital card / contact page
  let htmlResult = extractHtmlCardFields(body, finalUrl, renderedInnerText);

  // Fast Tier 1b: Enrich from discovered contact links + /contact, /contact-us, / on same origin via fast fetch BEFORE browser launch
  const parsedOrigin = new URL(finalUrl);
  const needsFallback =
    (status && status >= 400) ||
    !htmlResult.fields.address ||
    !htmlResult.fields.mobile ||
    !htmlResult.fields.email ||
    !htmlResult.fields.companyName;

  if (needsFallback && !options.skipOriginFallback) {
    const candidates = new Set();
    ['/contact', '/contact-us', '/'].forEach((p) => {
      candidates.add(new URL(p, parsedOrigin.origin).toString());
    });
    (htmlResult.contactLinks || []).slice(0, 2).forEach((u) => candidates.add(u));
    candidates.delete(finalUrl);

    const fallbackResults = await Promise.allSettled(
      Array.from(candidates).slice(0, 4).map((fbUrl) => readTarget(fbUrl))
    );
    for (const r of fallbackResults) {
      if (r.status === 'fulfilled' && r.value?.body && (!r.value.status || r.value.status < 400)) {
        const fbParsed = extractHtmlCardFields(r.value.body, r.value.finalUrl || finalUrl);
        mergeFields(htmlResult.fields, fbParsed.fields);
        if (!htmlResult.vcfUrl && fbParsed.vcfUrl) {
          htmlResult.vcfUrl = fbParsed.vcfUrl;
        }
      }
    }
  }

  // Tier 2: If static HTML & origin fallbacks still look like a client-side JS SPA (missing key fields), render via headless browser
  const hasCoreContactInfo = Boolean(
    htmlResult.fields.companyName &&
    htmlResult.fields.mobile &&
    htmlResult.fields.email &&
    htmlResult.fields.address
  );
  const stillSparseOrSpa =
    !usedBrowser &&
    !options.fetchImpl &&
    !options.disableBrowser &&
    !hasCoreContactInfo &&
    (htmlResult.visibleTextLength < 250 || (!htmlResult.fields.mobile && !htmlResult.fields.email && !htmlResult.fields.address));

  if (stillSparseOrSpa) {
    try {
      const targetForBrowser = (status && status >= 400) ? parsedOrigin.origin : finalUrl;
      const rendered = await renderWithHeadlessBrowser(targetForBrowser);
      if (rendered && rendered.innerText.length > 100) {
        const renderedParsed = extractHtmlCardFields(rendered.html, rendered.finalUrl, rendered.innerText);
        // A near-empty static page is a JavaScript app's shell: anything read from it was a guess from
        // the title and meta tags, so the rendered page, the one a visitor sees, wins.
        mergeFields(htmlResult.fields, renderedParsed.fields, { preferSource: htmlResult.visibleTextLength < 250 });
        if (!htmlResult.vcfUrl && renderedParsed.vcfUrl) htmlResult.vcfUrl = renderedParsed.vcfUrl;
        usedBrowser = true;
      }
    } catch (err) {
      if (String(err.message).includes('CAPTCHA')) throw err;
    }
  }

  // Follow linked .vcf card if present
  if (htmlResult.vcfUrl && (!htmlResult.fields.mobile || !htmlResult.fields.email || !htmlResult.fields.contactName)) {
    try {
      if (!options.skipSsrfCheck) await assertSafePublicUrl(htmlResult.vcfUrl);
      const vcfResp = await readTarget(htmlResult.vcfUrl);
      const vcfBody = vcfResp?.body || '';
      if (/BEGIN:VCARD/i.test(vcfBody)) {
        const vcfFields = parseRawText(vcfBody);
        mergeFields(htmlResult.fields, vcfFields);
      }
    } catch {
      // Ignore secondary .vcf fetch error
    }
  }

  extractAddressParts(htmlResult.fields);
  return {
    crawled: true,
    sourceType: usedBrowser ? 'rendered_html_url' : 'html_url',
    finalUrl,
    extractedText: htmlResult.visibleSnippet,
    fields: htmlResult.fields,
  };
}

module.exports = {
  crawlQrUrl,
  extractHtmlCardFields,
  isPrivateIp,
};
