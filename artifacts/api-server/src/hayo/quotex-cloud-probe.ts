/**
 * One-off feasibility probe: does Quotex let a PLAIN headless browser from this server reach its
 * sign-in page? No stealth, no proxy, no challenge solving — if Cloudflare challenges it, that is
 * the answer and the cloud-browser path is dropped (bypassing bot protection is out of scope).
 * Runs once ~45 s after boot; logs one line "[QuotexProbe] ...". Disable: QUOTEX_CLOUD_PROBE=off.
 */
let done = false;

export async function probeQuotexCloud(): Promise<void> {
  if (done || process.env.QUOTEX_CLOUD_PROBE === "off") return;
  done = true;
  let browser: any = null;
  try {
    const executablePath = process.env.PUPPETEER_EXECUTABLE_PATH || "/usr/bin/chromium";
    const puppeteer = (await import("puppeteer-core")).default;
    browser = await puppeteer.launch({ executablePath, headless: true, args: ["--no-sandbox", "--disable-setuid-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
    const page = await browser.newPage();
    const res = await page.goto("https://quotex.com/en/sign-in", { waitUntil: "domcontentloaded", timeout: 45_000 }).catch((e: any) => { console.warn("[QuotexProbe] goto:", e?.message); return null; });
    await new Promise(r => setTimeout(r, 20_000));                          // let any interstitial resolve on its own
    const info = await page.evaluate(() => ({
      title: document.title,
      url: location.href,
      challenge: !!document.querySelector('iframe[src*="challenges.cloudflare.com"], #challenge-form, #cf-challenge-running') || /just a moment|verify you are human|checking your browser/i.test(document.body?.innerText || ""),
      signInForm: !!document.querySelector('input[name="email"], input[type="email"]'),
      hasSettings: !!(window as any).settings,
    })).catch(() => null);
    console.log(`[QuotexProbe] status=${res?.status() ?? "none"} ` + JSON.stringify(info) +
      (info?.signInForm && !info?.challenge ? " -> PLAIN browser ALLOWED: cloud path feasible" : " -> blocked/challenged: cloud path NOT feasible without bypassing bot protection"));
  } catch (e: any) {
    console.warn("[QuotexProbe] failed:", e?.message);
  } finally {
    try { await browser?.close(); } catch { /* ignore */ }
  }
}

setTimeout(() => { void probeQuotexCloud(); }, 45_000);
