import { chromium } from "playwright";

const browser = await chromium.launch({ headless: true, args: ["--no-sandbox"] });
const page = await browser.newPage({ locale: "es-ES", timezoneId: "Europe/Madrid" });
const interesting = new Set();
page.on("request", request => {
  if (/dioco|mediaDocs|playlist|catalog/i.test(request.url())) {
    interesting.add(JSON.stringify({ kind: "request", method: request.method(), url: request.url(), postData: request.postData()?.slice(0, 4000) || null }));
  }
});
page.on("response", async response => {
  if (/dioco|mediaDocs|playlist|catalog/i.test(response.url())) {
    let body = "";
    try { body = (await response.text()).slice(0, 12000); } catch {}
    interesting.add(JSON.stringify({ kind: "response", status: response.status(), url: response.url(), body }));
  }
});
try {
  const response = await page.goto("https://www.languagereactor.com/c/es/st/t_st_br_seriesSciFi_dubbed_es", { waitUntil: "domcontentloaded", timeout: 60000 });
  console.log("NAV", JSON.stringify({ status: response?.status(), url: page.url() }));
  await page.waitForTimeout(18000);
  console.log("PAGE_TEXT", (await page.locator("body").innerText().catch(() => "")).slice(0, 5000));
  console.log("NETWORK_BEGIN");
  for (const entry of interesting) console.log("NETWORK", entry);
  console.log("NETWORK_END");
} finally {
  await browser.close();
}
