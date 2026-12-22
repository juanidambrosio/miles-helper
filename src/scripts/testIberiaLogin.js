/**
 * Headless Iberia probe: search MAD-BUE on 27/03/2027 with Pagar con Avios,
 * log in if asked, open "Vista mensual vuelos", replay /calendar/grid for the
 * rest of the year, and save the Avios rows to Mongo.
 *
 * Usage:
 *   node src/scripts/testIberiaLogin.js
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
const SEARCH = { origin: "MAD", destination: "BUE", date: "27/03/2027" };
const CITY_NAMES = { MAD: "Madrid", BUE: "Buenos Aires", EZE: "Buenos Aires" };
const YEAR_DAYS = 365;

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
    "authorization",
    "accept",
    "content-type",
    "accept-language",
    "x-observations-current-page",
    "x-request-osversion",
    "x-request-device",
    "x-request-appversion",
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

function taxFromEntry(entry) {
  const priced = [entry.totalPrice, entry.price, entry.cash].find((item) => item && typeof item === "object") || {};
  const taxes = moneyAmount(priced.tax ?? priced.taxes ?? entry.tax ?? entry.taxes ?? priced);
  const currency = String(priced.currency || priced.currencyCode || entry.currency || entry.currencyCode || "USD").toUpperCase();
  return { taxes, currency };
}

function rowsFromGrid(data) {
  const rows = [];
  const lastUpdatedDate = new Date().toISOString();
  for (const direction of ["outbound", "inbound"]) {
    const leg = data?.[direction];
    if (!leg) continue;
    for (const entry of leg.availabilityCalendar || []) {
      const value = entry.avios ?? entry.miles ?? entry.value;
      if (value == null || value === "") continue;
      const { taxes, currency } = taxFromEntry(entry);
      rows.push({
        direction,
        date: entry.date,
        origin: SEARCH.origin,
        destination: SEARCH.destination,
        avios: Number(value),
        taxes,
        currency,
        last_updated_date: lastUpdatedDate,
      });
    }
  }
  return rows.sort((a, b) => `${a.direction}:${a.date}`.localeCompare(`${b.direction}:${b.date}`));
}

function calendarCoveredThrough(data) {
  const dates = (data?.outbound?.availabilityCalendar || data?.inbound?.availabilityCalendar || [])
    .map((entry) => entry?.date)
    .filter((date) => /^\d{4}-\d{2}-\d{2}$/.test(date))
    .sort();
  return dates.at(-1) || null;
}

async function pageSnapshot(page) {
  const url = page.url();
  const title = await page.title().catch(() => "");
  const body = (await page.locator("body").innerText().catch(() => "")).replace(/\s+/g, " ").slice(0, 400);
  const captcha = await page.locator("iframe[src*='hcaptcha.com'], iframe[src*='captcha']").count().catch(() => 0);
  return { url, title, captchaFrames: captcha, body };
}

async function loginFormVisible(page) {
  const username = page.locator("#username, input[name='username'], input[type='email'], input[name='loginPage:theForm:loginEmailInput']").first();
  const password = page.locator("input[type='password'], input[name='loginPage:theForm:loginPasswordInput']").first();
  return (await username.isVisible().catch(() => false)) && (await password.isVisible().catch(() => false));
}

async function loginPrompted(page) {
  if (isLoginUrl(page.url()) || await loginFormVisible(page)) return true;
  const title = await page.title().catch(() => "");
  return /login\.iberia\.com/i.test(title);
}

async function acceptCookies(page) {
  const candidates = [
    page.locator("#onetrust-accept-btn-handler, #accept-recommended-btn-handler"),
    page.getByRole("button", { name: /permitirlas todas/i }),
    page.getByRole("button", { name: /rechazarlas todas/i }),
    page.getByRole("button", { name: /aceptar todas|allow all/i }),
  ];
  let button;
  for (const candidate of candidates) {
    const match = candidate.first();
    if (await match.isVisible().catch(() => false)) {
      button = match;
      break;
    }
  }
  const consentButton = page.locator("#onetrust-accept-btn-handler, #accept-recommended-btn-handler").first();
  if (!button && !(await consentButton.count())) return;
  if (button) {
    await button.click({ timeout: 5000 }).catch(() => button.click({ force: true }));
  } else {
    await consentButton.evaluate((element) => element.click()).catch(() => {});
  }
  await page.locator("#onetrust-banner-sdk, .onetrust-pc-dark-filter").first()
    .waitFor({ state: "hidden", timeout: 5000 }).catch(() => {});
  const overlayStillBlocks = await page.locator(".onetrust-pc-dark-filter").evaluate((element) => {
    const style = getComputedStyle(element);
    return style.display !== "none" && style.visibility !== "hidden" && Number(style.opacity) > 0;
  }).catch(() => false);
  if (overlayStillBlocks) {
    await page.evaluate(() => {
      document.querySelectorAll("#onetrust-consent-sdk, .onetrust-pc-dark-filter")
        .forEach((element) => element.remove());
    }).catch(() => {});
  }
}

async function fillCity(page, selector, city) {
  const searchText = cityName(city);
  const input = page.locator(selector).first();
  await input.waitFor({ state: "visible", timeout: 15000 });
  for (let fillAttempt = 0; fillAttempt < 3; fillAttempt++) {
    await input.click({ force: true });
    await input.fill("", { force: true });
    await input.pressSequentially(searchText, { delay: 100 });
    for (let attempt = 0; attempt < 15; attempt++) {
      const options = page.locator(".ui-autocomplete li, .ui-menu-item");
      for (let index = 0; index < await options.count(); index++) {
        const option = options.nth(index);
        if (!(await option.isVisible().catch(() => false))) continue;
        const text = (await option.innerText().catch(() => "")).trim().toLowerCase();
        if (!text.includes(searchText.toLowerCase()) && !text.includes(String(city).toLowerCase())) continue;
        await option.evaluate((element) => (element.querySelector("a") || element).click());
        return;
      }
      await page.waitForTimeout(500);
    }
  }
  throw new Error(`No visible Iberia autocomplete option matched ${searchText} (${city}).`);
}

async function searchFlight(page) {
  await page.context().addCookies([{
    name: "IBERIACOM_PERSONALIZATION",
    value: SPANISH_MARKET_COOKIE,
    domain: ".iberia.com",
    path: "/",
  }]);
  await page.goto(SEARCH_HOME, { waitUntil: "domcontentloaded", timeout: 60000 });
  await page.locator("#flight_origin1").waitFor({ state: "visible", timeout: 30000 });
  await acceptCookies(page);

  const trigger = page.locator("#ticketops-seeker-button");
  if (await trigger.count() && !/solo\s+ida|one\s+way/i.test(await trigger.innerText())) {
    await trigger.click();
    const choice = page.locator("#ticketops-seeker-menu .ui-menu-item-link__text, #ticketops-seeker-menu [role='option']")
      .filter({ hasText: /solo\s+ida|one\s+way/i }).first();
    await choice.waitFor({ state: "visible", timeout: 10000 });
    await choice.click();
  }

  await fillCity(page, "#flight_origin1", SEARCH.origin);
  await page.locator("#flight_origin1").press("Tab");
  await fillCity(page, "#flight_destiny1", SEARCH.destination);
  await page.locator("#flight_destiny1").press("Tab");

  const dateInput = page.locator("#flight_round_date1, #flight_date1").first();
  await dateInput.waitFor({ state: "visible", timeout: 15000 });
  await dateInput.focus();
  await dateInput.fill(SEARCH.date, { force: true });
  await dateInput.dispatchEvent("change");
  await dateInput.press("Tab");

  await acceptCookies(page);
  const avios = page.locator("#paywithAvios");
  if (!(await avios.count())) throw new Error("Pagar con Avios checkbox was not found.");
  if (!(await avios.isChecked())) {
    await page.locator("label[for='paywithAvios']").click({ force: true });
  }
  if (!(await avios.isChecked())) throw new Error("Pagar con Avios could not be checked.");

  const originValue = await page.locator("#flight_origin1").inputValue();
  const destinationValue = await page.locator("#flight_destiny1").inputValue();
  const dateValue = await dateInput.inputValue();
  if (!originValue || !destinationValue || dateValue !== SEARCH.date) {
    throw new Error(`Search form was incomplete: origin="${originValue}" destination="${destinationValue}" date="${dateValue}".`);
  }

  await page.locator("#buttonSubmit1").click({ force: true });
}

async function waitForLoginOrResults(page) {
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    await acceptCookies(page);
    if (await loginPrompted(page)) return "login";
    const monthly = page.locator("button, a, [role='button']")
      .filter({ hasText: /vista mensual(?: de)? vuelos|monthly view of flights/i }).first();
    if (await monthly.isVisible().catch(() => false)) return "results";
    const leftSearchHome = /iberia\.com/i.test(page.url())
      && !/\/es\/?\?language=es/i.test(page.url())
      && !(await page.locator("#flight_origin1").isVisible().catch(() => false));
    if (leftSearchHome) return "results";
    await page.waitForTimeout(400);
  }
  if (await loginPrompted(page)) return "login";
  if (await page.locator("#flight_origin1").isVisible().catch(() => false)) {
    throw new Error("Search stayed on the Iberia homepage; login was not requested.");
  }
  return "results";
}

async function loginFields(page) {
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    const username = page.locator("#username, input[name='username'], input[type='email'], input[name='loginPage:theForm:loginEmailInput']").first();
    const password = page.locator("input[type='password'], input[name='loginPage:theForm:loginPasswordInput']").first();
    if (await username.isVisible().catch(() => false) && await password.isVisible().catch(() => false)) {
      return { username, password };
    }
    await page.waitForTimeout(300);
  }
  throw new Error("Iberia login form is not available.");
}

async function attemptLogin(page) {
  const usernameValue = process.env.AVIOS_USERNAME;
  const passwordValue = process.env.AVIOS_PASSWORD;
  if (!usernameValue || !passwordValue) {
    return { ok: false, reason: "missing_credentials", message: "Set AVIOS_USERNAME and AVIOS_PASSWORD in .env." };
  }

  await acceptCookies(page);
  let fields;
  try {
    fields = await loginFields(page);
  } catch (error) {
    return { ok: false, reason: "login_form_missing", message: error.message, ...(await pageSnapshot(page)) };
  }

  await fields.username.fill(usernameValue, { force: true });
  await fields.password.fill(passwordValue, { force: true });

  const beforeSubmit = await pageSnapshot(page);
  if (beforeSubmit.captchaFrames > 0) {
    return { ok: false, reason: "captcha", message: "Iberia showed hCaptcha before submit.", ...beforeSubmit };
  }

  const submit = page.locator("#loginPage\\:theForm\\:loginSubmit, button[type='submit']").first();
  if (!(await submit.isVisible().catch(() => false))) {
    return { ok: false, reason: "submit_missing", message: "Log in button was not visible.", ...beforeSubmit };
  }

  await submit.click();
  try {
    await page.waitForURL((url) => !isLoginUrl(url.toString()), { timeout: 45000, waitUntil: "domcontentloaded" });
  } catch {
    // Stay on the login host and report the page state below.
  }

  const loginDeadline = Date.now() + 15000;
  while (Date.now() < loginDeadline && await loginPrompted(page)) {
    await page.waitForTimeout(400);
  }
  const settled = await pageSnapshot(page);
  const stillRejected = /couldn't sign you in|review your login details|no se pudo iniciar sesión|revisa tus datos de acceso/i.test(settled.body);
  if (!(await loginPrompted(page)) && !stillRejected) {
    return { ok: true, reason: "signed_in", ...settled };
  }
  if (settled.captchaFrames > 0) {
    return { ok: false, reason: "captcha", message: "Iberia showed a captcha after submit.", ...settled };
  }
  if (stillRejected) {
    return { ok: false, reason: "rejected", message: "Iberia rejected the login details.", ...settled };
  }
  return { ok: false, reason: "still_on_login", message: "Login did not leave the sign-in page.", ...settled };
}

async function monthlyViewControl(page) {
  const control = page.locator("button, a, [role='button']")
    .filter({ hasText: /vista mensual(?: de)? vuelos|monthly view of flights|monthly flights(?: view)?|view monthly flights/i })
    .first();
  if (await control.count() && await control.isVisible().catch(() => false)) return control;
  return null;
}

async function waitForMonthlyView(page) {
  const deadline = Date.now() + 45000;
  while (Date.now() < deadline) {
    if (await loginPrompted(page)) throw new Error("Iberia asked for login again before the monthly view.");
    await acceptCookies(page);
    const control = await monthlyViewControl(page);
    if (control) return control;
    await page.waitForTimeout(400);
  }
  const controls = await page.locator("button, a, [role='button']").evaluateAll((elements) =>
    elements.map((element) => (element.textContent || "").trim()).filter(Boolean).slice(0, 40)
  ).catch(() => []);
  throw new Error(`Could not find Vista mensual vuelos on ${page.url()}. Visible controls: ${JSON.stringify(controls)}`);
}

function watchGrid(page) {
  const captures = [];
  const onResponse = async (response) => {
    if (!isGridUrl(response.url())) return;
    try {
      const request = response.request();
      const headers = replayHeaders(await request.allHeaders());
      let body = null;
      try { body = request.postDataJSON(); } catch { /* Keep the response even if the body is not JSON. */ }
      captures.push({
        status: response.status(),
        data: JSON.parse(await response.text()),
        request: { body, headers },
      });
    } catch (error) {
      console.error(`Could not parse calendar-grid response: ${error.message}`);
    }
  };
  page.on("response", onResponse);
  return {
    captures,
    stop: () => page.off("response", onResponse),
  };
}

async function openMonthlyView(page, gridWatch) {
  const monthly = await waitForMonthlyView(page);
  const previousCount = gridWatch.captures.length;
  await monthly.click();
  const deadline = Date.now() + 60000;
  while (gridWatch.captures.length <= previousCount && Date.now() < deadline) {
    await page.waitForTimeout(200);
  }
  const captured = gridWatch.captures.at(-1);
  if (!captured || gridWatch.captures.length <= previousCount) {
    throw new Error("No /calendar/grid response arrived after opening Vista mensual vuelos.");
  }
  if ([401, 403, 429].includes(captured.status)) {
    throw new Error(`Calendar endpoint stopped the session with HTTP ${captured.status}.`);
  }
  if (!captured.request?.body || !captured.request?.headers?.authorization) {
    throw new Error("The captured /calendar/grid request did not include a replayable body and bearer token.");
  }
  return captured;
}

async function replayGridRequest(page, baseRequest, searchDate) {
  const body = structuredClone(baseRequest.body);
  if (!Array.isArray(body.slices) || !body.slices.length) {
    throw new Error("The captured calendar request has no flight slice to update.");
  }
  body.slices = body.slices.map((slice, index) => index === 0
    ? { ...slice, date: formatIsoDate(parseUiDate(searchDate)) }
    : slice);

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
    status: result.status,
    data: result.data,
    request: baseRequest,
    rows: rowsFromGrid(result.data),
    coveredThrough: calendarCoveredThrough(result.data),
  };
}

async function replayGridWithRetries(page, baseRequest, searchDate) {
  const firstDate = parseUiDate(searchDate);
  let lastError;
  for (let offset = 0; offset < 12; offset++) {
    const candidate = formatUiDate(addDays(firstDate, offset));
    try {
      const captured = await replayGridRequest(page, baseRequest, candidate);
      if (captured.rows.length) return { ...captured, searchDate: candidate };
    } catch (error) {
      lastError = error;
      if (/HTTP 401|HTTP 403|bearer token|359 días|posteriores a 359/i.test(error.message)) throw error;
    }
    await page.waitForTimeout(1000);
  }
  throw new Error(`No Avios calendar values appeared in 12 replay dates from ${searchDate}. ${lastError?.message || ""}`.trim());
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
  const operations = rows.map((row) => ({
    updateOne: {
      filter: { origin: row.origin, destination: row.destination, date: row.date },
      update: {
        $set: {
          origin: row.origin,
          destination: row.destination,
          date: row.date,
          avios: row.avios,
          taxes: row.taxes,
          currency: row.currency,
          last_updated_date: row.last_updated_date,
        },
      },
      upsert: true,
    },
  }));
  const result = await collection.bulkWrite(operations, { ordered: false });
  return { upserted: result.upsertedCount, modified: result.modifiedCount };
}

async function captureYear(page, firstCapture) {
  const startDate = formatIsoDate(parseUiDate(SEARCH.date));
  const yearEnd = formatIsoDate(addDays(parseUiDate(SEARCH.date), YEAR_DAYS - 1));
  const bookingLimit = formatIsoDate(addDays(new Date(), 359));
  const targetDate = yearEnd < bookingLimit ? yearEnd : bookingLimit;
  const merged = new Map();
  let cursor = startDate;
  let latest = null;
  let windows = 0;
  let upserted = 0;
  let modified = 0;
  let baseRequest = firstCapture.request;
  let captured = {
    rows: rowsFromGrid(firstCapture.data),
    coveredThrough: calendarCoveredThrough(firstCapture.data),
    request: firstCapture.request,
  };

  while (cursor <= targetDate && windows < 8) {
    if (windows > 0) {
      try {
        captured = await replayGridWithRetries(page, baseRequest, formatUiDate(new Date(`${cursor}T00:00:00Z`)));
      } catch (error) {
        if (/359 días|posteriores a 359/i.test(error.message)) break;
        throw error;
      }
    } else if (!captured.rows.length) {
      captured = await replayGridWithRetries(page, baseRequest, SEARCH.date);
    }

    const rows = captured.rows.filter((row) => row.date >= startDate && row.date <= targetDate);
    const mongoResult = await saveRowsToMongo(rows);
    upserted += mongoResult.upserted;
    modified += mongoResult.modified;
    for (const row of rows) merged.set(row.date, row);
    windows++;

    const nextLatest = captured.coveredThrough || rows.map((row) => row.date).sort().at(-1);
    if (!nextLatest || (latest && nextLatest <= latest)) break;
    latest = nextLatest;
    if (latest >= targetDate) break;
    cursor = formatIsoDate(addDays(new Date(`${latest}T00:00:00Z`), 1));
    await page.waitForTimeout(250);
  }

  const dates = [...merged.keys()].sort();
  return {
    values: merged.size,
    firstDate: dates[0] || null,
    lastDate: dates.at(-1) || null,
    windows,
    upserted,
    modified,
    targetDate,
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
    headless: process.env.IBERIA_HEADED === "1" ? false : true,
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
  const context = await openBrowser();
  const page = context.pages()[0] || await context.newPage();
  const gridWatch = watchGrid(page);
  let result;
  try {
    await searchFlight(page);
    const next = await waitForLoginOrResults(page);
    const loginResult = next !== "login"
      ? { ok: true, reason: "already", ...(await pageSnapshot(page)) }
      : await attemptLogin(page);
    if (!loginResult.ok) {
      result = { search: SEARCH, ...loginResult };
    } else {
      const firstCapture = await openMonthlyView(page, gridWatch);
      gridWatch.stop();
      const calendar = await captureYear(page, firstCapture);
      result = {
        ok: true,
        reason: loginResult.reason,
        search: SEARCH,
        calendar,
        ...(await pageSnapshot(page)),
      };
    }
  } catch (error) {
    result = {
      ok: false,
      reason: "browser_error",
      message: error.message || String(error),
      search: SEARCH,
      ...(page.isClosed() ? {} : await pageSnapshot(page).catch(() => ({}))),
    };
  } finally {
    gridWatch.stop();
    await context.close().catch(() => {});
    await mongoClient?.close().catch(() => {});
  }
  console.log(JSON.stringify(result, null, 2));
  if (!result.ok) process.exitCode = 1;
}

main().catch((error) => {
  console.log(JSON.stringify({ ok: false, reason: "script_error", message: error.message || String(error) }, null, 2));
  process.exitCode = 1;
});
