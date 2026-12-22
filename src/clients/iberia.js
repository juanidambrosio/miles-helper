/**
 * Headless Iberia Avios capture for DEFAULT_ROUTES.
 * Searches each route round trip, opens "Vista mensual vuelos",
 * replays /calendar/grid for the rest of the bookable year, and saves Mongo rows.
 *
 * Usage:
 *   node src/clients/iberia.js
 */

const fs = require("fs");
const path = require("path");
const { MongoClient } = require("mongodb");

const PROJECT_ROOT = path.join(__dirname, "..", "..");
require("dotenv").config({ path: path.join(PROJECT_ROOT, ".env") });

const PROFILE_DIR = process.env.AVIOS_CHROME_USER_DATA_DIR || path.join(PROJECT_ROOT, ".avios-profile");
const FIREFOX_PROFILE_DIR = path.join(PROFILE_DIR, "camoucat");
const SEARCH_HOME = "https://www.iberia.com/es/?language=es";
const SPANISH_MARKET_COOKIE = "ES|ES|es| | |ES|";
const GRID_HOST = "ibisservices.iberia.com";
const GRID_PATH = "/api/sse-rpa/rs/v1/calendar/grid";
const DEFAULT_ROUTES = [
  "MAD-EZE", "BCN-EZE", "MAD-MVD", "MAD-SCL", "BCN-SCL",
  "MAD-MEX", "MAD-BOG", "MAD-LIM", "MAD-GRU", "MAD-GIG", "MAD-UIO",
];
const CITY_NAMES = {
  MAD: "Madrid",
  BCN: "Barcelona",
  EZE: "Buenos Aires",
  MVD: "Montevideo",
  SCL: "Santiago",
  MEX: "Ciudad de México",
  BOG: "Bogotá",
  LIM: "Lima",
  GRU: "São Paulo",
  GIG: "Río de Janeiro",
  UIO: "Quito",
};

let mongoClient;

function cityName(code) {
  return CITY_NAMES[String(code).toUpperCase()] || code;
}

function parseUiDate(value) {
  const match = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(value);
  if (!match) throw new Error(`Expected date in DD/MM/YYYY format, received ${value}.`);
  return new Date(Date.UTC(Number(match[3]), Number(match[2]) - 1, Number(match[1])));
}

function formatUiDate(date) {
  return `${String(date.getUTCDate()).padStart(2, "0")}/${String(date.getUTCMonth() + 1).padStart(2, "0")}/${date.getUTCFullYear()}`;
}

function formatIsoDate(date) {
  return date.toISOString().slice(0, 10);
}

function addDays(date, days) {
  const result = new Date(date);
  result.setUTCDate(result.getUTCDate() + days);
  return result;
}

function isLoginUrl(url) {
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.toLowerCase();
    if (host === "login.iberia.com") return true;
    if (host === "accounts.iberia.com" && /login/i.test(parsed.pathname)) return true;
    return /(^|\.)iberia\.com$/.test(host) && /\/login/i.test(parsed.pathname);
  } catch {
    return false;
  }
}

function isGridUrl(url) {
  try {
    const parsed = new URL(url);
    return parsed.hostname === GRID_HOST && parsed.pathname === GRID_PATH;
  } catch {
    return false;
  }
}

function replayHeaders(headers) {
  const allowed = [
    "authorization", "accept", "content-type", "accept-language",
    "x-observations-current-page", "x-request-osversion", "x-request-device", "x-request-appversion",
  ];
  return Object.fromEntries(allowed.filter((name) => headers?.[name]).map((name) => [name, headers[name]]));
}

function moneyAmount(value) {
  if (value == null || value === "") return null;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string") {
    const parsed = Number(value.replace(/,/g, ""));
    return Number.isFinite(parsed) ? parsed : null;
  }
  if (typeof value === "object") return moneyAmount(value.tax ?? value.taxes ?? value.amount ?? value.total ?? value.value);
  return null;
}

function rowsFromGrid(data, origin, destination) {
  const rows = [];
  const lastUpdatedDate = new Date().toISOString();
  const legs = [
    { direction: "outbound", origin, destination, leg: data?.outbound },
    { direction: "inbound", origin: destination, destination: origin, leg: data?.inbound },
  ];
  for (const item of legs) {
    for (const entry of item.leg?.availabilityCalendar || []) {
      const value = entry.avios ?? entry.miles ?? entry.value;
      if (value == null || value === "") continue;
      const priced = [entry.totalPrice, entry.price, entry.cash].find((part) => part && typeof part === "object") || {};
      rows.push({
        origin: item.origin,
        destination: item.destination,
        date: entry.date,
        avios: Number(value),
        taxes: moneyAmount(priced.tax ?? priced.taxes ?? entry.tax ?? entry.taxes ?? priced),
        currency: String(priced.currency || priced.currencyCode || entry.currency || entry.currencyCode || "USD").toUpperCase(),
        last_updated_date: lastUpdatedDate,
      });
    }
  }
  return rows;
}

function calendarCoveredThrough(data) {
  const dates = [...(data?.outbound?.availabilityCalendar || []), ...(data?.inbound?.availabilityCalendar || [])]
    .map((entry) => entry?.date)
    .filter((date) => /^\d{4}-\d{2}-\d{2}$/.test(date))
    .sort();
  return dates.at(-1) || null;
}

async function loginFormVisible(page) {
  const username = page.locator("#username, input[name='username'], input[type='email'], input[name='loginPage:theForm:loginEmailInput']").first();
  const password = page.locator("input[type='password'], input[name='loginPage:theForm:loginPasswordInput']").first();
  return (await username.isVisible().catch(() => false)) && (await password.isVisible().catch(() => false));
}

async function loginPrompted(page) {
  if (isLoginUrl(page.url()) || await loginFormVisible(page)) return true;
  return /login\.iberia\.com/i.test(await page.title().catch(() => ""));
}

function isBookingUrl(url) {
  try {
    return /(^|\.)booking\.com$/i.test(new URL(url).hostname);
  } catch {
    return false;
  }
}

async function closeBookingPages(context, keepPage) {
  for (const extra of context.pages()) {
    if (extra !== keepPage && isBookingUrl(extra.url())) await extra.close().catch(() => {});
  }
}

async function assertFlightSearchPage(page) {
  if (isBookingUrl(page.url()) || /vuelo\+hotel|\/hotel/i.test(page.url())) {
    throw new Error(`Left the Iberia flight search for ${page.url()}.`);
  }
}

async function selectFlightTab(page) {
  const flightTab = page.locator("#ui-id-1, a.search-tab").filter({ hasText: /^vuelo$/i }).first();
  if (await flightTab.count()) await flightTab.click();
  await page.locator("#flight_origin1").waitFor({ state: "visible", timeout: 15000 });
}

async function acceptCookies(page) {
  const button = page.locator("#onetrust-accept-btn-handler, #accept-recommended-btn-handler").first();
  if (await button.isVisible().catch(() => false)) {
    await button.click({ timeout: 5000 }).catch(() => button.click({ force: true }));
  } else if (await button.count()) {
    await button.evaluate((element) => element.click()).catch(() => {});
  }
  await page.locator("#onetrust-banner-sdk, .onetrust-pc-dark-filter").first()
    .waitFor({ state: "hidden", timeout: 5000 }).catch(() => {});
  const overlayStillBlocks = await page.locator(".onetrust-pc-dark-filter").evaluate((element) => {
    const style = getComputedStyle(element);
    return style.display !== "none" && style.visibility !== "hidden" && Number(style.opacity) > 0;
  }).catch(() => false);
  if (overlayStillBlocks) {
    await page.evaluate(() => {
      document.querySelectorAll("#onetrust-consent-sdk, .onetrust-pc-dark-filter").forEach((element) => element.remove());
    }).catch(() => {});
  }
}

async function fillCity(page, selector, city) {
  const searchText = cityName(city);
  const code = String(city).toUpperCase();
  const input = page.locator(selector).first();
  await input.waitFor({ state: "visible", timeout: 15000 });
  for (let fillAttempt = 0; fillAttempt < 3; fillAttempt++) {
    await input.click({ force: true });
    await input.press(process.platform === "darwin" ? "Meta+A" : "Control+A");
    await input.press("Backspace");
    await input.fill("", { force: true });
    await input.pressSequentially(searchText, { delay: 100 });
    for (let attempt = 0; attempt < 15; attempt++) {
      const options = page.locator(".ui-autocomplete li, .ui-autocomplete .ui-menu-item");
      let fallback = null;
      for (let index = 0; index < await options.count(); index++) {
        const option = options.nth(index);
        if (!(await option.isVisible().catch(() => false))) continue;
        const text = (await option.innerText().catch(() => "")).trim();
        const lower = text.toLowerCase();
        if (/lo sentimos|no encontramos|no results|sin resultados/i.test(text)) continue;
        const hasCode = new RegExp(`\\(${code}\\)`, "i").test(text);
        const hasName = lower.includes(searchText.toLowerCase());
        if (!hasCode && !hasName) continue;
        if (hasCode) {
          await option.evaluate((element) => (element.querySelector("a") || element).click());
          if (await input.inputValue()) return;
        } else if (!fallback) {
          fallback = option;
        }
      }
      if (fallback) {
        await fallback.evaluate((element) => (element.querySelector("a") || element).click());
        if (await input.inputValue()) return;
      }
      await page.waitForTimeout(500);
    }
  }
  throw new Error(`No visible Iberia autocomplete option matched ${searchText} (${city}).`);
}

async function searchRoute(page, origin, destination, date) {
  await page.context().addCookies([{
    name: "IBERIACOM_PERSONALIZATION",
    value: SPANISH_MARKET_COOKIE,
    domain: ".iberia.com",
    path: "/",
  }]);
  await page.goto(SEARCH_HOME, { waitUntil: "domcontentloaded", timeout: 60000 });
  await page.locator("#flight_origin1").waitFor({ state: "visible", timeout: 30000 });
  await acceptCookies(page);
  await closeBookingPages(page.context(), page);
  await assertFlightSearchPage(page);
  await selectFlightTab(page);

  const trigger = page.locator("#ticketops-seeker-button");
  if (await trigger.count() && !/ida\s+y\s+vuelta|round\s+trip/i.test(await trigger.innerText())) {
    await trigger.click();
    const choice = page.locator("#ticketops-seeker-menu .ui-menu-item-link__text, #ticketops-seeker-menu [role='option']")
      .filter({ hasText: /ida\s+y\s+vuelta|round\s+trip/i }).first();
    await choice.waitFor({ state: "visible", timeout: 10000 });
    await choice.click();
  }

  await fillCity(page, "#flight_origin1", origin);
  await page.locator("#flight_origin1").press("Tab");
  await fillCity(page, "#flight_destiny1", destination);
  await page.locator("#flight_destiny1").press("Tab");

  const departure = page.locator("#flight_round_date1, #flight_date1").first();
  await departure.waitFor({ state: "visible", timeout: 15000 });
  await departure.focus();
  await departure.fill(date, { force: true });
  await departure.dispatchEvent("change");
  await departure.press("Tab");

  const returnDate = formatUiDate(addDays(parseUiDate(date), 7));
  const returning = page.locator("#flight_return_date1, #flight_round_date2, #flight_date2").first();
  await returning.waitFor({ state: "attached", timeout: 15000 });
  await returning.evaluate((element, value) => {
    element.value = value;
    element.dispatchEvent(new Event("input", { bubbles: true }));
    element.dispatchEvent(new Event("change", { bubbles: true }));
  }, returnDate);
  if ((await returning.inputValue()) !== returnDate) {
    throw new Error(`Return date was not set: expected ${returnDate}, got "${await returning.inputValue()}".`);
  }

  await acceptCookies(page);
  const avios = page.locator("#paywithAvios");
  if (!(await avios.count())) throw new Error("Pagar con Avios checkbox was not found.");
  if (!(await avios.isChecked())) {
    await page.locator("label[for='paywithAvios']").evaluate((element) => element.click());
  }
  if (!(await avios.isChecked())) throw new Error("Pagar con Avios could not be checked.");

  const originValue = await page.locator("#flight_origin1").inputValue();
  const destinationValue = await page.locator("#flight_destiny1").inputValue();
  if (!originValue || !destinationValue) {
    throw new Error(`Search form was incomplete for ${origin}-${destination}: origin="${originValue}" destination="${destinationValue}".`);
  }
  // Desktop round-trip searches open Iberia in a new tab and send this page to Booking.com.
  await page.evaluate(() => sessionStorage.setItem("bookingSearchExtensionExecuted", "true"));
  await page.locator("#buttonSubmit1").evaluate((element) => element.click());
  const leftHome = Date.now() + 30000;
  while (Date.now() < leftHome) {
    const flightPage = page.context().pages().find((candidate) => /iberia\.com/i.test(candidate.url()) && !/iberia\.com\/es\/?(\?language=es)?$/i.test(candidate.url())) || page;
    await closeBookingPages(page.context(), flightPage);
    if (isBookingUrl(page.url()) && flightPage !== page) return flightPage;
    await assertFlightSearchPage(flightPage);
    if (!/iberia\.com\/es\/?(\?language=es)?$/i.test(flightPage.url()) || await loginPrompted(flightPage)) return flightPage;
    await page.waitForTimeout(400);
  }
  const body = (await page.locator("body").innerText().catch(() => "")).replace(/\s+/g, " ").slice(0, 300);
  throw new Error(`Search stayed on the Iberia homepage: ${body}`);
}

async function loginIfNeeded(page) {
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    await acceptCookies(page);
    await closeBookingPages(page.context(), page);
    await assertFlightSearchPage(page);
    if (await loginPrompted(page)) break;
    if (await page.locator("button, a, [role='button']").filter({ hasText: /vista mensual(?: de)? vuelos/i }).first().isVisible().catch(() => false)) {
      return;
    }
    if (/ibbkerror/i.test(page.url())) throw new Error("Iberia booking error page.");
    await page.waitForTimeout(400);
  }
  if (!(await loginPrompted(page))) {
    if (/iberia\.com\/es\/?(\?language=es)?$/i.test(page.url())) {
      const body = (await page.locator("body").innerText().catch(() => "")).replace(/\s+/g, " ").slice(0, 300);
      throw new Error(`Search never left the Iberia homepage: ${body}`);
    }
    return;
  }

  const usernameValue = process.env.AVIOS_USERNAME;
  const passwordValue = process.env.AVIOS_PASSWORD;
  if (!usernameValue || !passwordValue) throw new Error("Set AVIOS_USERNAME and AVIOS_PASSWORD.");

  const fieldDeadline = Date.now() + 30000;
  let username;
  let password;
  while (Date.now() < fieldDeadline) {
    username = page.locator("#username, input[name='username'], input[type='email'], input[name='loginPage:theForm:loginEmailInput']").first();
    password = page.locator("input[type='password'], input[name='loginPage:theForm:loginPasswordInput']").first();
    if (await username.isVisible().catch(() => false) && await password.isVisible().catch(() => false)) break;
    await page.waitForTimeout(300);
  }
  if (!(await loginFormVisible(page))) throw new Error("Iberia login form is not available.");

  await username.fill(usernameValue, { force: true });
  await password.fill(passwordValue, { force: true });
  if (await page.locator("iframe[src*='hcaptcha.com']").count()) {
    throw new Error("Iberia showed hCaptcha; headless login cannot solve it.");
  }

  const submit = page.locator("#loginPage\\:theForm\\:loginSubmit, button[type='submit']").first();
  await submit.click();
  const loginDeadline = Date.now() + 45000;
  while (Date.now() < loginDeadline && await loginPrompted(page)) await page.waitForTimeout(400);
  if (await loginPrompted(page)) {
    const body = (await page.locator("body").innerText().catch(() => "")).replace(/\s+/g, " ").slice(0, 240);
    throw new Error(`Login did not finish: ${body}`);
  }
}

function watchGrid(page) {
  const captures = [];
  const onResponse = async (response) => {
    if (!isGridUrl(response.url())) return;
    try {
      const request = response.request();
      captures.push({
        status: response.status(),
        data: JSON.parse(await response.text()),
        request: {
          body: request.postDataJSON(),
          headers: replayHeaders(await request.allHeaders()),
        },
      });
    } catch (error) {
      console.error(`Could not parse calendar-grid response: ${error.message}`);
    }
  };
  page.on("response", onResponse);
  return { captures, stop: () => page.off("response", onResponse) };
}

async function openMonthlyView(page, gridWatch) {
  const deadline = Date.now() + 45000;
  let monthly = null;
  while (Date.now() < deadline) {
    await acceptCookies(page);
    await closeBookingPages(page.context(), page);
    await assertFlightSearchPage(page);
    monthly = page.locator("button, a, [role='button']")
      .filter({ hasText: /vista mensual(?: de)? vuelos|monthly view of flights/i }).first();
    if (await monthly.isVisible().catch(() => false)) break;
    monthly = null;
    await page.waitForTimeout(400);
  }
  if (!monthly) {
    const body = (await page.locator("body").innerText().catch(() => "")).replace(/\s+/g, " ").slice(0, 300);
    throw new Error(`Could not find Vista mensual vuelos on ${page.url()}. ${body}`);
  }

  const previousCount = gridWatch.captures.length;
  await monthly.click();
  const gridDeadline = Date.now() + 60000;
  while (gridWatch.captures.length <= previousCount && Date.now() < gridDeadline) await page.waitForTimeout(200);
  const captured = gridWatch.captures.at(-1);
  if (!captured || gridWatch.captures.length <= previousCount) {
    throw new Error("No /calendar/grid response arrived after opening Vista mensual vuelos.");
  }
  if ([401, 403, 429].includes(captured.status)) {
    throw new Error(`Calendar endpoint stopped the session with HTTP ${captured.status}.`);
  }
  if (!captured.request?.body || !captured.request?.headers?.authorization) {
    throw new Error("The captured /calendar/grid request was not replayable.");
  }
  return captured;
}

async function replayGrid(page, baseRequest, origin, destination, date) {
  const body = structuredClone(baseRequest.body);
  if (!Array.isArray(body.slices) || !body.slices.length) {
    throw new Error("The captured calendar request has no flight slice to update.");
  }
  const iso = formatIsoDate(parseUiDate(date));
  body.slices = [{ ...body.slices[0], origin, destination, date: iso }];

  const result = await page.evaluate(async ({ url, requestBody, headers }) => {
    const response = await fetch(url, {
      method: "POST",
      credentials: "include",
      headers,
      body: JSON.stringify(requestBody),
    });
    const text = await response.text();
    let data;
    try { data = JSON.parse(text); } catch { data = { nonJsonResponse: text.slice(0, 500) }; }
    return { status: response.status, ok: response.ok, data };
  }, {
    url: `https://${GRID_HOST}${GRID_PATH}`,
    requestBody: body,
    headers: replayHeaders(baseRequest.headers),
  });

  if (!result.ok) throw new Error(`Calendar request replay failed with HTTP ${result.status}: ${JSON.stringify(result.data).slice(0, 300)}`);
  return {
    data: result.data,
    rows: rowsFromGrid(result.data, origin, destination),
    coveredThrough: calendarCoveredThrough(result.data),
  };
}

async function getFlightsCollection() {
  if (!process.env.MONGO_URL) throw new Error("MONGO_URL is required to save Avios calendar values.");
  if (!mongoClient) {
    mongoClient = new MongoClient(process.env.MONGO_URL, { serverApi: { version: "1" } });
    await mongoClient.connect();
  }
  const collection = mongoClient.db("flight_alerts").collection("flights");
  await collection.createIndex(
    { origin: 1, destination: 1, date: 1 },
    { unique: true, name: "avios_origin_destination_date_unique" }
  );
  return collection;
}

async function saveRowsToMongo(rows) {
  if (!rows.length) return { upserted: 0, modified: 0 };
  const collection = await getFlightsCollection();
  const result = await collection.bulkWrite(rows.map((row) => ({
    updateOne: {
      filter: { origin: row.origin, destination: row.destination, date: row.date },
      update: { $set: row },
      upsert: true,
    },
  })), { ordered: false });
  return { upserted: result.upsertedCount, modified: result.modifiedCount };
}

async function captureDirection(page, baseRequest, origin, destination, startDate, targetDate) {
  const merged = new Map();
  let cursor = startDate;
  let latest = null;
  let windows = 0;
  let upserted = 0;
  let modified = 0;

  while (cursor <= targetDate && windows < 8) {
    const captured = await replayGrid(page, baseRequest, origin, destination, formatUiDate(new Date(`${cursor}T00:00:00Z`)));
    const rows = captured.rows
      .filter((row) => row.origin === origin && row.destination === destination)
      .filter((row) => row.date >= startDate && row.date <= targetDate);
    const mongoResult = await saveRowsToMongo(rows);
    upserted += mongoResult.upserted;
    modified += mongoResult.modified;
    for (const row of rows) merged.set(row.date, row);
    windows++;

    const nextLatest = captured.coveredThrough;
    if (!nextLatest || (latest && nextLatest <= latest)) break;
    latest = nextLatest;
    if (latest >= targetDate) break;
    cursor = formatIsoDate(addDays(new Date(`${latest}T00:00:00Z`), 1));
    await page.waitForTimeout(250);
  }

  return { origin, destination, values: merged.size, windows, upserted, modified };
}

async function captureRoute(page, baseRequest, origin, destination, startDate, targetDate) {
  const outbound = await captureDirection(page, baseRequest, origin, destination, startDate, targetDate);
  const inbound = await captureDirection(page, baseRequest, destination, origin, startDate, targetDate);
  return {
    origin,
    destination,
    outbound,
    inbound,
    values: outbound.values + inbound.values,
    upserted: outbound.upserted + inbound.upserted,
    modified: outbound.modified + inbound.modified,
  };
}

async function openBrowser() {
  fs.mkdirSync(FIREFOX_PROFILE_DIR, { recursive: true });
  const { Camoucat } = await import("camoucat");
  const os = process.platform === "darwin" ? "macos" : process.platform === "win32" ? "windows" : "linux";
  const inContainer = process.env.CHROME_NO_SANDBOX === "1";
  const firefoxUserPrefs = { "intl.accept_languages": "es-ES, es" };
  if (inContainer) firefoxUserPrefs["security.sandbox.content.level"] = 0;
  return Camoucat({
    persistent_context: true,
    user_data_dir: FIREFOX_PROFILE_DIR,
    os,
    headless: true,
    locale: "es-ES",
    timezoneId: "Europe/Madrid",
    extraHTTPHeaders: { "Accept-Language": "es-ES,es;q=0.9" },
    window: [1440, 1000],
    screen: { min_width: 1440, min_height: 1000 },
    exclude_addons: ["UBO"],
    firefox_user_prefs: firefoxUserPrefs,
    ...(inContainer ? { env: { ...process.env, MOZ_DISABLE_CONTENT_SANDBOX: "1" } } : {}),
  });
}

async function main() {
  const startDate = formatIsoDate(addDays(new Date(), 1));
  const targetDate = formatIsoDate(addDays(new Date(), 359));
  const startUiDate = formatUiDate(new Date(`${startDate}T00:00:00Z`));
  const [firstOrigin, firstDestination] = DEFAULT_ROUTES[0].split("-");

  const context = await openBrowser();
  let page = context.pages()[0] || await context.newPage();
  const routes = [];
  let gridWatch = { stop() {} };

  try {
    page = await searchRoute(page, firstOrigin, firstDestination, startUiDate) || page;
    gridWatch = watchGrid(page);
    await loginIfNeeded(page);
    const firstCapture = await openMonthlyView(page, gridWatch);
    gridWatch.stop();

    for (const route of DEFAULT_ROUTES) {
      const [origin, destination] = route.split("-");
      console.log(`Capturing round trip ${origin}-${destination}...`);
      try {
        routes.push(await captureRoute(page, firstCapture.request, origin, destination, startDate, targetDate));
      } catch (error) {
        if (/359 días|posteriores a 359/i.test(error.message)) {
          routes.push({ origin, destination, error: error.message });
          break;
        }
        routes.push({ origin, destination, error: error.message });
      }
    }

    console.log(JSON.stringify({ ok: routes.every((route) => !route.error), startDate, targetDate, routes }, null, 2));
    if (routes.some((route) => route.error)) process.exitCode = 1;
  } finally {
    gridWatch.stop();
    await context.close().catch(() => {});
    await mongoClient?.close().catch(() => {});
  }
}

main().catch((error) => {
  console.error(error.message || error);
  process.exitCode = 1;
});
