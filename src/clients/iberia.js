/**
 * Search reward availability on the Spanish Iberia site, open "Vista mensual vuelos",
 * and capture the calendar-grid response the site sends to ibisservices.
 *
 * The isolated Google Chrome profile is .avios-profile. Login credentials are
 * read only from AVIOS_USERNAME and AVIOS_PASSWORD in the project .env file.
 * hCaptcha is left for the user to complete in the headed Chrome window.
 * Login submissions are limited to one every five minutes.
 * Round-trip mode searches each direction separately so each monthly calendar
 * supplies values for the leg currently being searched.
 *
 * Usage:
 *   node scripts/aviosCalendar.js
 *   node scripts/aviosCalendar.js --routes MAD-EZE,BCN-EZE,MAD-MVD,MAD-SCL,BCN-SCL,MAD-MEX,MAD-BOG,MAD-LIM,MAD-GRU,MAD-GIG,MAD-UIO
 *   node scripts/aviosCalendar.js --origin MAD --destination EZE
 *   node scripts/aviosCalendar.js --origin MAD --destination EZE --date 01/03/2027
 *   node scripts/aviosCalendar.js --origin MAD --destination EZE --one-way
 *   node scripts/aviosCalendar.js --origin MAD --destination EZE --upload-existing-only
 *
 * Writes normalized JSON and CSV files under scripts/out/.
 */

const fs = require("fs");
const fsp = require("fs/promises");
const path = require("path");
const { execFile } = require("child_process");
const { promisify } = require("util");
const { chromium } = require("playwright");
const { MongoClient } = require("mongodb");

const execFileAsync = promisify(execFile);

require("dotenv").config({ path: path.join(__dirname, "..", ".env") });

const CHROME_PROFILE_DIR = process.env.AVIOS_CHROME_USER_DATA_DIR || path.join(__dirname, "..", ".avios-profile");
const LOGIN_ATTEMPT_FILE = path.join(CHROME_PROFILE_DIR, ".last-login-attempt");
const LOGIN_COOLDOWN_MS = 5 * 60 * 1000;
const GRID_HOST = "ibisservices.iberia.com";
const GRID_PATH = "/api/sse-rpa/rs/v1/calendar/grid";
const SEARCH_HOME = "https://www.iberia.com/es/";
const SPANISH_MARKET_COOKIE = "ES|ES|es| | |ES|";
const LOGIN_HOME = "https://login.iberia.com/";
const OUT_DIR = path.join(__dirname, "out");
const DEFAULT_ROUTES = [
  "MAD-EZE", "BCN-EZE", "MAD-MVD", "MAD-SCL", "BCN-SCL",
  "MAD-MEX", "MAD-BOG", "MAD-LIM", "MAD-GRU", "MAD-GIG", "MAD-UIO",
];
let openContext;
let mongoClient;

const CITY_NAMES = {
  MAD: "Madrid",
  EZE: "Buenos Aires",
  BUE: "Buenos Aires",
};

function parseArgs(argv) {
  const args = { origin: "", destination: "", routes: "", browser: "chrome", date: formatUiDate(addDays(new Date(), 1)), headed: true, roundTrip: true, yearDays: 365, uploadExistingOnly: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--headed") args.headed = true;
    else if (arg === "--headless") args.headed = false;
    else if (arg === "--one-way") args.roundTrip = false;
    else if (arg === "--round-trip") args.roundTrip = true;
    else if (arg === "--upload-existing-only") args.uploadExistingOnly = true;
    else if (arg === "--date") {
      args.date = argv[++i];
      args.dateExplicit = true;
    }
    else if (arg.startsWith("--")) args[arg.slice(2)] = argv[++i];
  }
  args.yearDays = Number(args.yearDays) || 365;
  return args;
}

function parseRoutes(args) {
  if (args.routes) {
    return String(args.routes).split(",").map((route) => route.trim()).filter(Boolean).map((route) => {
      const match = /^([A-Za-z]{3})-([A-Za-z]{3})$/.exec(route);
      if (!match) throw new Error(`Invalid route "${route}"; use ORIGIN-DESTINATION airport codes.`);
      return { origin: match[1].toUpperCase(), destination: match[2].toUpperCase() };
    });
  }
  if (args.origin || args.destination) {
    const origin = String(args.origin || "").trim().toUpperCase();
    const destination = String(args.destination || "").trim().toUpperCase();
    if (!/^[A-Z]{3}$/.test(origin) || !/^[A-Z]{3}$/.test(destination)) {
      throw new Error("Pass both --origin and --destination as 3-letter airport codes.");
    }
    return [{ origin, destination }];
  }
  return DEFAULT_ROUTES.map((route) => {
    const [origin, destination] = route.split("-");
    return { origin, destination };
  });
}

function parseUiDate(value) {
  const isoMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (isoMatch) return new Date(Date.UTC(Number(isoMatch[1]), Number(isoMatch[2]) - 1, Number(isoMatch[3])));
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

function cityName(codeOrCity) {
  return CITY_NAMES[String(codeOrCity).toUpperCase()] || codeOrCity;
}

function isLoginUrl(url) {
  try {
    const parsed = new URL(url);
    return /^(accounts|login)\.iberia\.com$/i.test(parsed.hostname) && /login/i.test(parsed.pathname);
  } catch {
    return false;
  }
}

function isGoogleLogin(url) {
  try {
    return new URL(url).hostname === "accounts.google.com";
  } catch {
    return false;
  }
}

function isAuthenticationError(error) {
  return /cooldown|sign-in|captcha|authentication|HTTP (401|403|429)|login form|login details/i.test(String(error?.message || error));
}

function assertLoginCooldown() {
  let lastAttempt = 0;
  try {
    lastAttempt = Number(fs.readFileSync(LOGIN_ATTEMPT_FILE, "utf8").trim());
  } catch {
    // First sign-in in this isolated profile.
  }
  const remaining = lastAttempt + LOGIN_COOLDOWN_MS - Date.now();
  if (Number.isFinite(lastAttempt) && lastAttempt > 0 && remaining > 0) {
    throw new Error(`Avios sign-in cooldown: wait ${Math.ceil(remaining / 1000)} seconds before submitting again.`);
  }
}

function recordLoginAttempt() {
  assertLoginCooldown();
  const descriptor = fs.openSync(LOGIN_ATTEMPT_FILE, "w", 0o600);
  try {
    fs.writeSync(descriptor, String(Date.now()));
  } finally {
    fs.closeSync(descriptor);
  }
}

function watchManualLoginSubmission(page) {
  let recorded = false;
  const mark = () => {
    if (recorded) return;
    recordLoginAttempt();
    recorded = true;
  };
  const onRequest = (request) => {
    if (request.method() !== "POST") return;
    try {
      const requestUrl = new URL(request.url());
      if (/\.iberia\.com$/i.test(requestUrl.hostname) && /login/i.test(requestUrl.pathname)) mark();
    } catch {
      // Ignore non-URL request strings.
    }
  };
  page.on("request", onRequest);
  return { mark, stop: () => page.off("request", onRequest) };
}

async function loginFields(page) {
  const deadline = Date.now() + 30000;
  const usernameSelector = "#username, input[name='username'], input[name='email'], input[type='email'], input[name='identifier'], input[name='loginPage:theForm:loginEmailInput'], input[placeholder*='E-mail' i], input[placeholder*='Iberia Club' i]";
  while (Date.now() < deadline) {
    const username = page.locator(usernameSelector).first();
    const password = page.locator("input[type='password'], input[name='loginPage:theForm:loginPasswordInput'], input[placeholder='Password' i]").first();
    if (await username.isVisible().catch(() => false) && await password.isVisible().catch(() => false)) {
      return { username, password };
    }
    await page.waitForTimeout(300);
  }
  const controls = await page.locator("input").evaluateAll((inputs) => inputs.map((input) => ({
    id: input.id,
    name: input.name,
    type: input.type,
    placeholder: input.placeholder,
    visible: input.getClientRects().length > 0,
  }))).catch(() => []);
  const buttons = await page.locator("button, a, [role='button']").evaluateAll((elements) =>
    elements.map((element) => (element.textContent || "").trim()).filter(Boolean).slice(0, 40)
  ).catch(() => []);
  const pageUrl = new URL(page.url());
  throw new Error(`Iberia login form is not available at ${pageUrl.origin}${pageUrl.pathname}; controls=${JSON.stringify(controls)}; buttons=${JSON.stringify(buttons)}.`);
}

async function waitForManualLogin(page, onSubmitted) {
  await page.bringToFront();
  await page.evaluate(() => {
    document.documentElement.style.zoom = "80%";
    window.scrollTo(0, 0);
  }).catch(() => {});
  console.log("Chrome is waiting for you to solve hCaptcha and press Continue.");
  const deadline = Date.now() + 10 * 60 * 1000;
  while (Date.now() < deadline) {
    if (!isLoginUrl(page.url())) {
      onSubmitted();
      return;
    }
    const body = (await page.locator("body").innerText().catch(() => ""))
      .replace(/\s+/g, " ")
      .toLowerCase();
    if (/couldn't sign you in|review your login details|no se pudo iniciar sesión|revisa tus datos de acceso/.test(body)) {
      onSubmitted();
      throw new Error("Iberia rejected the login details from .env.");
    }
    await page.waitForTimeout(1000);
  }
  throw new Error("Iberia sign-in did not finish in Chrome within 10 minutes.");
}

async function login(page) {
  const usernameValue = process.env.AVIOS_USERNAME;
  const passwordValue = process.env.AVIOS_PASSWORD;
  if (!usernameValue || !passwordValue) {
    throw new Error("Set AVIOS_USERNAME and AVIOS_PASSWORD in flight-alerts/.env.");
  }
  assertLoginCooldown();

  // Prefer Iberia's login host when the flight site has sent us to the
  // accounts host. After signing in, captureWindow returns to www.iberia.com.
  if (new URL(page.url()).hostname.toLowerCase() !== "login.iberia.com") {
    console.log("Opening Iberia's login.iberia.com sign-in...");
    await page.goto(LOGIN_HOME, { waitUntil: "domcontentloaded", timeout: 60000 });
    if (new URL(page.url()).hostname.toLowerCase() === "accounts.iberia.com") {
      throw new Error("Iberia redirected login.iberia.com to accounts.iberia.com; no credentials were submitted.");
    }
  }

  const { username, password } = await loginFields(page);
  await username.fill(usernameValue);
  await password.fill(passwordValue);
  if ((await username.inputValue()) !== usernameValue || (await password.inputValue()) !== passwordValue) {
    throw new Error("The complete login details could not be entered from .env.");
  }

  const hasCaptcha = await page.locator("iframe[src*='hcaptcha.com']").count().then((n) => n > 0);
  if (hasCaptcha) {
    const monitor = watchManualLoginSubmission(page);
    try {
      await waitForManualLogin(page, monitor.mark);
    } finally {
      monitor.stop();
    }
    return;
  }

  const submit = page.locator("#loginPage\\:theForm\\:loginSubmit");
  if (!(await submit.isVisible().catch(() => false))) {
    throw new Error("Iberia login page did not show the Log in button.");
  }
  console.log("Clicking Log in...");
  recordLoginAttempt();
  await submit.click();
  try {
    await page.waitForURL((url) => !isLoginUrl(url.toString()), { timeout: 45000, waitUntil: "domcontentloaded" });
  } catch (error) {
    const url = page.url();
    const body = (await page.locator("body").innerText().catch(() => "")).replace(/\s+/g, " ").slice(0, 400);
    const captcha = await page.locator("iframe[src*='hcaptcha.com'], iframe[src*='captcha']").count();
    console.log(`Login wait ended on ${url}. Captcha frames: ${captcha}. Page text: ${body}`);
    if (!isLoginUrl(url)) return;
    throw error;
  }
}

async function acceptCookies(page) {
  const accept = page.locator("#onetrust-accept-btn-handler, #accept-recommended-btn-handler");
  const acceptByText = page.locator("#onetrust-banner-sdk button, #onetrust-consent-sdk button").filter({
    hasText: /^(accept|aceptar|allow all|aceptar todo)$/i,
  });
  await accept.first().waitFor({ state: "visible", timeout: 8000 }).catch(() => {});
  const button = await accept.first().isVisible().catch(() => false) ? accept.first() : acceptByText.first();
  if (await button.isVisible().catch(() => false)) {
    console.log("Accepting cookies...");
    await button.click({ timeout: 5000 }).catch(() => button.click({ force: true }));
    await page.locator("#onetrust-banner-sdk, .onetrust-pc-dark-filter").first()
      .waitFor({ state: "hidden", timeout: 5000 }).catch(() => {});
  }
  const stillBlocking = await page.locator(".onetrust-pc-dark-filter, #onetrust-banner-sdk").first().isVisible().catch(() => false);
  if (stillBlocking) {
    await page.evaluate(() => {
      document.querySelectorAll("#onetrust-consent-sdk, .onetrust-pc-dark-filter").forEach((node) => node.remove());
    });
  }
}

async function selectTripType(page, roundTrip) {
  const target = roundTrip ? /ida\s+y\s+vuelta|round\s+trip/i : /solo\s+ida|one\s+way/i;
  await acceptCookies(page);
  console.log(`Selecting ${roundTrip ? "round-trip" : "one-way"} Avios search...`);
  const trigger = page.locator("#ticketops-seeker-button");
  if (!(await trigger.count())) return;
  if (target.test(await trigger.innerText())) return;
  await trigger.click();
  const choice = page.locator(
    "#ticketops-seeker-menu .ui-menu-item-link__text, #ticketops-seeker-menu [role='option'], .ui-selectmenu-menu .ui-menu-item-link__text"
  ).filter({ hasText: target }).first();
  await choice.waitFor({ state: "visible", timeout: 10000 });
  await choice.click();
  const selected = await trigger.innerText();
  if (!target.test(selected)) throw new Error(`Iberia did not select ${roundTrip ? "round trip" : "one way"}; trip selector shows "${selected}".`);
  console.log(`Trip type selected: ${selected.trim()}`);
}

async function fillCity(page, selector, city, { useCurrentFocus = false } = {}) {
  const searchText = cityName(city);
  console.log(`Entering ${searchText}...`);
  const input = page.locator(selector).first();
  await input.waitFor({ state: "visible", timeout: 15000 });
  const isFocused = useCurrentFocus && await input.evaluate((element) => document.activeElement === element);
  if (!isFocused) await input.focus();
  await input.fill("");
  await input.pressSequentially(searchText, { delay: 100 });
  for (let attempt = 0; attempt < 15; attempt++) {
    const options = page.locator(".ui-autocomplete li, .ui-menu-item");
    for (let index = 0; index < await options.count(); index++) {
      const option = options.nth(index);
      if (!(await option.isVisible().catch(() => false))) continue;
      const text = (await option.innerText().catch(() => "")).trim().toLowerCase();
      if (!text.includes(searchText.toLowerCase()) && !text.includes(String(city).toLowerCase())) continue;
      const clickable = option.locator("a, div, span").first();
      if (await clickable.count()) await clickable.click();
      else await option.click();
      return;
    }
    await page.waitForTimeout(500);
  }
  throw new Error(`No visible Iberia autocomplete option matched ${searchText} (${city}) for ${selector}.`);
}

async function fillDateField(page, selector, date, label) {
  console.log(`Setting ${label} date ${date}...`);
  const candidates = page.locator(selector);
  let input;
  for (let index = 0; index < await candidates.count(); index++) {
    const candidate = candidates.nth(index);
    if (await candidate.isVisible().catch(() => false)) {
      input = candidate;
      break;
    }
  }
  if (!input) {
    const controls = await page.locator("input").evaluateAll((elements) => elements.map((element) => ({
      id: element.id,
      name: element.name,
      type: element.type,
      placeholder: element.placeholder,
      value: element.value,
      visible: element.getClientRects().length > 0,
    })));
    throw new Error(`Could not find visible ${label} date input matching ${selector}; inputs=${JSON.stringify(controls)}.`);
  }
  const isFocused = await input.evaluate((element) => document.activeElement === element);
  if (!isFocused) await input.focus();
  await input.fill(date);
  await input.dispatchEvent("change");
  await input.press("Tab");
}

async function prepareAndSubmitSearch(page, args, searchDate) {
  await acceptCookies(page);
  await selectTripType(page, args.roundTrip);
  await fillCity(page, "#flight_origin1", args.origin);
  console.log("Tabbing from origin to destination...");
  await page.locator("#flight_origin1").press("Tab");
  await fillCity(page, "#flight_destiny1", args.destination, { useCurrentFocus: true });
  console.log("Tabbing from destination to departure date...");
  await page.locator("#flight_destiny1").press("Tab");
  await fillDateField(page, "#flight_round_date1, #flight_date1", searchDate, "departure");
  if (args.roundTrip) {
    const returnDate = args.returnDate || formatUiDate(addDays(parseUiDate(searchDate), 7));
    await fillDateField(page, "#flight_round_date2, #flight_date2, input[id*='return'], input[name*='return']", returnDate, "return");
  }
  const avios = page.locator("#paywithAvios");
  if (await avios.count() && !(await avios.isChecked())) {
    console.log("Selecting Pagar con Avios...");
    await page.locator("label[for='paywithAvios']").click();
  }
  console.log("Submitting the Iberia flight search...");
  await page.locator("#buttonSubmit1").click();
}

function isGridResponse(response) {
  try {
    const url = new URL(response.url());
    return url.hostname === GRID_HOST && url.pathname === GRID_PATH;
  } catch {
    return false;
  }
}

async function monthlyViewControl(page) {
  try {
    const control = page.locator("button, a, [role='button']")
      .filter({ hasText: /vista mensual(?: de)? vuelos|monthly view of flights|monthly flights(?: view)?|view monthly flights/i })
      .first();
    if (await control.count() && await control.isVisible().catch(() => false)) return control;
  } catch {
    // The search form may be navigating between results and the login flow.
  }
  return null;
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
    const origin = leg.slice?.origin || "";
    const destination = leg.slice?.destination || "";
    for (const entry of leg.availabilityCalendar || []) {
      const value = entry.avios ?? entry.miles ?? entry.value;
      if (value == null || value === "") continue;
      const { taxes, currency } = taxFromEntry(entry);
      rows.push({
        direction,
        date: entry.date,
        origin,
        destination,
        avios: Number(value),
        taxes,
        currency,
        last_updated_date: lastUpdatedDate,
      });
    }
  }
  return rows.sort((a, b) => `${a.direction}:${a.date}`.localeCompare(`${b.direction}:${b.date}`));
}

function calendarCoveredThrough(data, direction) {
  const leg = data?.[direction] || data?.outbound || data?.inbound;
  const dates = (leg?.availabilityCalendar || [])
    .map((entry) => entry?.date)
    .filter((date) => /^\d{4}-\d{2}-\d{2}$/.test(date))
    .sort();
  return dates.at(-1) || null;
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

function existingGrid(args) {
  const stem = `iberia-${args.origin}-${args.destination}-calendar-grid`;
  const jsonPath = path.join(OUT_DIR, `${stem}.json`);
  const csvPath = path.join(OUT_DIR, `${stem}.csv`);
  let saved = { rows: [], responseKeys: [] };
  try {
    saved = JSON.parse(fs.readFileSync(jsonPath, "utf8"));
  } catch {
    // Start a new capture when there is no prior output.
  }
  return { jsonPath, csvPath, saved };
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

async function saveRowsToMongo(rows, args) {
  if (!rows.length) return { upserted: 0, modified: 0 };
  const collection = await getFlightsCollection();
  const operations = rows.map((row) => {
    const origin = row.direction === "inbound" ? args.destination : args.origin;
    const destination = row.direction === "inbound" ? args.origin : args.destination;
    return {
      updateOne: {
        // This compound match is the idempotency key; $set refreshes the existing Avios value.
        filter: { origin, destination, date: row.date },
        update: {
          $set: {
            origin,
            destination,
            date: row.date,
            avios: row.avios,
            taxes: row.taxes,
            currency: row.currency,
            ...(row.last_updated_date ? { last_updated_date: row.last_updated_date } : {}),
          },
        },
        upsert: true,
      },
    };
  });
  const result = await collection.bulkWrite(operations, { ordered: false });
  return { upserted: result.upsertedCount, modified: result.modifiedCount };
}

function writeGridFiles(rows, args, data, searchDate, direction) {
  const { jsonPath, csvPath, saved } = existingGrid(args);
  const merged = new Map((saved.rows || []).map((row) => [`${row.direction}:${row.date}`, row]));
  for (const row of rows) merged.set(`${row.direction}:${row.date}`, row);
  const allRows = [...merged.values()].sort((a, b) => `${a.direction}:${a.date}`.localeCompare(`${b.direction}:${b.date}`));
  const responseKeys = [...new Set([...(saved.responseKeys || []), ...Object.keys(data || {})])];
  const coverageThrough = { ...(saved.coverageThrough || {}) };
  const coveredThrough = calendarCoveredThrough(data, "outbound");
  if (direction && coveredThrough) {
    coverageThrough[direction] = [coverageThrough[direction], coveredThrough].filter(Boolean).sort().at(-1);
  }
  fs.writeFileSync(jsonPath, JSON.stringify({
    searchedAt: new Date().toISOString(),
    site: "www.iberia.com",
    origin: args.origin,
    destination: args.destination,
    tripType: args.roundTrip ? "round-trip" : "one-way",
    lastSearchDate: searchDate,
    coverageThrough,
    rows: allRows,
    responseKeys,
  }, null, 2));
  const headers = ["direction", "date", "origin", "destination", "avios", "taxes", "currency", "last_updated_date"];
  const csv = [headers, ...allRows.map((row) => headers.map((header) => row[header] ?? ""))]
    .map((row) => row.map((value) => {
      const text = String(value);
      return /[",\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
    }).join(","))
    .join("\n") + "\n";
  fs.writeFileSync(csvPath, csv);
  return { jsonPath, csvPath, rows: allRows };
}

async function openSpanishHome(page) {
  await page.context().addCookies([{
    name: "IBERIACOM_PERSONALIZATION",
    value: SPANISH_MARKET_COOKIE,
    domain: ".iberia.com",
    path: "/",
  }]);
  let response = await page.goto(SEARCH_HOME, { waitUntil: "domcontentloaded", timeout: 60000 });
  if (!new URL(page.url()).pathname.startsWith("/es")) {
    console.log(`Iberia opened ${page.url()}; opening https://www.iberia.com/es/ instead.`);
    response = await page.goto(SEARCH_HOME, { waitUntil: "domcontentloaded", timeout: 60000 });
  }
  return response;
}

async function captureWindow(page, args, searchDate, gridResponses) {
  console.log(`Searching ${args.origin} → ${args.destination} from ${searchDate} (${args.roundTrip ? "round trip" : "one way"})...`);
  const homeResponse = await openSpanishHome(page);
  if ([401, 403, 429].includes(homeResponse?.status())) {
    throw new Error(`Iberia homepage returned HTTP ${homeResponse.status()}; stopped before submitting the flight search.`);
  }
  if (isGoogleLogin(page.url())) {
    throw new Error("Iberia redirected to Google sign-in. Stopped without selecting a Google account.");
  }
  if (isLoginUrl(page.url())) {
    await login(page);
    await openSpanishHome(page);
  }
  if (await page.locator("#flight_origin1").count()) {
    await prepareAndSubmitSearch(page, args, searchDate);
  }

  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    if (isGoogleLogin(page.url())) {
      throw new Error("Iberia redirected to Google sign-in. Stopped without selecting a Google account.");
    }
    if (isLoginUrl(page.url())) {
      await login(page);
      continue;
    }
    if (!/\.iberia\.com$/i.test(new URL(page.url()).hostname)) {
      throw new Error(`Iberia redirected outside its site to ${new URL(page.url()).origin}; no calendar data was captured.`);
    }
    if (await monthlyViewControl(page)) break;
    await page.waitForTimeout(500);
  }
  const monthlyControl = await monthlyViewControl(page);
  if (!monthlyControl) {
    const controls = await page.locator("button, a, [role='button']").evaluateAll((elements) =>
      elements.map((element) => (element.textContent || "").trim()).filter(Boolean).slice(0, 80)
    );
    throw new Error(`Could not find the monthly flights view on ${page.url()}. Visible controls: ${JSON.stringify(controls)}`);
  }

  const previousCount = gridResponses.length;
  console.log("Clicking the monthly flights view...");
  await monthlyControl.click();
  const responseDeadline = Date.now() + 60000;
  while (gridResponses.length <= previousCount && Date.now() < responseDeadline) await page.waitForTimeout(200);
  if (gridResponses.length <= previousCount) throw new Error(`No ${GRID_PATH} response arrived after opening monthly view.`);

  const gridResponse = gridResponses.at(-1);
  if ([401, 403, 429].includes(gridResponse.status)) {
    throw new Error(`Calendar endpoint stopped the session with HTTP ${gridResponse.status}.`);
  }
  const data = gridResponse.data;
  const rows = rowsFromGrid(data);
  if (!rows.length) {
    const rawPath = path.join(OUT_DIR, `iberia-${args.origin}-${args.destination}-calendar-grid.raw.json`);
    fs.writeFileSync(rawPath, JSON.stringify(data, null, 2));
    throw new Error(`Calendar grid response had no date/Avios rows. Raw response saved to ${rawPath}.`);
  }
  const byDirection = Object.groupBy ? Object.groupBy(rows, (row) => row.direction) : rows.reduce((grouped, row) => {
    (grouped[row.direction] ||= []).push(row);
    return grouped;
  }, {});
  console.log(`Captured ${rows.length} values: ${Object.entries(byDirection).map(([direction, values]) => `${direction}=${values.length}`).join(", ")}.`);
  return { rows, data, request: gridResponse.request, coveredThrough: calendarCoveredThrough(data, "outbound") };
}

async function replayGridRequest(page, baseRequest, args, searchDate) {
  if (!baseRequest?.body || !baseRequest?.headers?.authorization) {
    throw new Error("The captured calendar request did not include a replayable body and bearer token.");
  }
  const body = structuredClone(baseRequest.body);
  if (!Array.isArray(body.slices) || !body.slices.length) {
    throw new Error("The captured calendar request has no flight slice to update.");
  }
  body.slices = body.slices.map((slice, index) => index === 0
    ? { ...slice, origin: args.origin, destination: args.destination, date: formatIsoDate(parseUiDate(searchDate)) }
    : slice);

  let result;
  try {
    result = await page.evaluate(async ({ url, requestBody, headers }) => {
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
  } catch (error) {
    throw new Error(`Calendar request replay failed: ${error.message}`);
  }

  if (!result.ok) throw new Error(`Calendar request replay failed with HTTP ${result.status}.`);
  const rows = rowsFromGrid(result.data);
  const coveredThrough = calendarCoveredThrough(result.data, "outbound");
  if (!rows.length) return { rows, data: result.data, request: baseRequest, coveredThrough };
  console.log(`Replayed calendar request for ${args.origin} → ${args.destination} from ${searchDate}: ${rows.length} Avios values through ${coveredThrough || "unknown date"}.`);
  return { rows, data: result.data, request: baseRequest, coveredThrough };
}

async function replayGridWithRetries(page, baseRequest, args, searchDate) {
  const firstDate = parseUiDate(searchDate);
  let lastError;
  for (let offset = 0; offset < 12; offset++) {
    const candidate = formatUiDate(addDays(firstDate, offset));
    if (offset) console.log(`No Avios values from ${searchDate}; replaying from ${candidate}.`);
    try {
      const captured = await replayGridRequest(page, baseRequest, args, candidate);
      if (captured.rows.length) return { ...captured, searchDate: candidate };
    } catch (error) {
      lastError = error;
      if (/HTTP 401|HTTP 403|bearer token|request replay/i.test(error.message)) throw error;
    }
    await page.waitForTimeout(1000);
  }
  throw new Error(`No Avios calendar values appeared in 12 replay dates from ${searchDate}. ${lastError?.message || ""}`.trim());
}

async function captureWindowWithRetries(page, args, searchDate, gridResponses, existingRows) {
  const firstDate = parseUiDate(searchDate);
  const candidateDates = [formatUiDate(firstDate)];
  const knownAvailabilityDates = existingRows
    .filter((row) => row.date >= formatIsoDate(firstDate))
    .map((row) => row.date)
    .sort();
  for (const date of knownAvailabilityDates) {
    const formatted = formatUiDate(new Date(`${date}T00:00:00Z`));
    if (!candidateDates.includes(formatted)) candidateDates.push(formatted);
  }
  for (let offset = 1; candidateDates.length < 12; offset++) {
    const formatted = formatUiDate(addDays(firstDate, offset));
    if (!candidateDates.includes(formatted)) candidateDates.push(formatted);
  }

  let lastError;
  for (const candidate of candidateDates.slice(0, 12)) {
    try {
      if (candidate !== searchDate) console.log(`No monthly calendar from ${searchDate}; trying ${candidate} instead.`);
      return { ...(await captureWindow(page, args, candidate, gridResponses)), searchDate: candidate };
    } catch (error) {
      lastError = error;
      const firstLine = error.message.split("\n")[0];
      console.log(`Search from ${candidate} failed before a calendar: ${firstLine}`);
      if (isLoginUrl(page.url()) || isGoogleLogin(page.url()) || isAuthenticationError(error) || /HTTP (401|403|429)|onetrust|intercepts pointer events/i.test(error.message)) throw error;
    }
  }
  throw new Error(`No monthly calendar appeared for ${candidateDates.slice(0, 12).join(", ")}. Last error: ${lastError?.message || "unknown error"}`);
}

function directionBounds(rows, direction) {
  const dates = rows.filter((row) => row.direction === direction).map((row) => row.date).sort();
  return { first: dates[0], last: dates.at(-1) };
}

async function openChromeContext(args) {
  if (args.browser && args.browser !== "chrome") {
    throw new Error(`Unsupported browser "${args.browser}"; this script uses Chrome.`);
  }
  fs.mkdirSync(CHROME_PROFILE_DIR, { recursive: true });
  // Fargate runs as root without a Chrome sandbox or a large /dev/shm.
  const containerArgs = process.env.CHROME_NO_SANDBOX === "1"
    ? ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"]
    : [];
  openContext = await chromium.launchPersistentContext(CHROME_PROFILE_DIR, {
    channel: "chrome",
    headless: !args.headed,
    locale: "es-ES",
    timezoneId: "Europe/Madrid",
    extraHTTPHeaders: { "Accept-Language": "es-ES,es;q=0.9" },
    viewport: { width: 1440, height: 1000 },
    ignoreDefaultArgs: ["--enable-automation"],
    args: [
      "--lang=es-ES",
      "--disable-blink-features=AutomationControlled",
      "--disable-crash-reporter",
      "--disable-breakpad",
      ...containerArgs,
    ],
  });
  await openContext.route("**/*", (route) => {
    if (["image", "media"].includes(route.request().resourceType())) return route.abort();
    return route.continue();
  });
  return openContext;
}

async function runCaptureMulti(args, routes, targetDate, stopMonth) {
  const today = formatIsoDate(new Date());
  const defaultStart = formatIsoDate(addDays(new Date(`${today}T00:00:00Z`), 1));
  const explicitStart = args.dateExplicit ? formatIsoDate(parseUiDate(args.date)) : null;
  const routeStates = routes.map((route) => {
    const routeArgs = { ...args, ...route };
    const saved = existingGrid(routeArgs).saved;
    return {
      route,
      routeArgs,
      rows: saved.rows || [],
      coverageThrough: {},
      directions: {},
      issues: [],
    };
  });

  const uploadedRows = routeStates.reduce((total, state) => total + state.rows.length, 0);
  if (args.uploadExistingOnly) {
    for (const state of routeStates) {
      if (!state.rows.length) continue;
      const result = await saveRowsToMongo(state.rows, state.routeArgs);
      console.log(`${state.route.origin}→${state.route.destination}: upserted saved rows (${result.upserted} inserted, ${result.modified} updated).`);
    }
    return { rows: uploadedRows, targetDate, uploadedExisting: true };
  }

  const directions = args.roundTrip ? ["outbound", "inbound"] : ["outbound"];
  const queue = [];
  for (const state of routeStates) {
    for (const direction of directions) {
      const currentRows = state.rows.filter((row) => row.direction === direction);
      const bounds = directionBounds(state.rows, direction);
      const knownCoverage = state.coverageThrough[direction] || bounds.last || null;
      const cursor = explicitStart || defaultStart;
      if (cursor > targetDate) {
        state.directions[direction] = {
          ...bounds,
          values: currentRows.length,
          reachedStopMonth: false,
          coverageThrough: knownCoverage,
          stopReason: `Saved calendar coverage already reaches ${targetDate}.`,
        };
        continue;
      }
      queue.push({ state, direction, cursor, windows: 0, reachedStopMonth: false });
    }
  }

  if (!queue.length) {
    const result = { targetDate, routes: routeStates.map((state) => ({
      ...state.route,
      directions: state.directions,
      values: state.rows.length,
      issues: state.issues,
    })), partial: false, issues: [] };
    console.log(`Calendar capture result: ${JSON.stringify(result)}`);
    return result;
  }

  const context = await openChromeContext(args);
  const page = context.pages()[0] || await context.newPage();
  const gridResponses = [];
  const onGridResponse = async (response) => {
    if (!isGridResponse(response)) return;
    try {
      const text = await response.text();
      const request = response.request();
      const requestHeaders = await request.allHeaders();
      let requestBody = null;
      try { requestBody = request.postDataJSON(); } catch { /* Continue without request metadata if it is not JSON. */ }
      gridResponses.push({
        status: response.status(),
        data: JSON.parse(text),
        request: { body: requestBody, headers: replayHeaders(requestHeaders) },
      });
      console.log(`Captured calendar-grid response (${text.length} bytes).`);
    } catch (error) {
      console.error(`Could not parse calendar-grid response: ${error.message}`);
    }
  };
  page.on("response", onGridResponse);

  let baseRequest = null;
  let endpointBlocked = false;
  while (queue.length && !endpointBlocked) {
    const task = queue.shift();
    const { state, direction } = task;
    const queryArgs = direction === "inbound"
      ? { ...state.routeArgs, origin: state.route.destination, destination: state.route.origin, roundTrip: false }
      : { ...state.routeArgs, roundTrip: false };
    const requestedDate = formatUiDate(new Date(`${task.cursor}T00:00:00Z`));
    let captured;
    try {
      console.log(`Queue ${state.route.origin}→${state.route.destination} ${direction} from ${requestedDate} (${queue.length} other calendar windows queued).`);
      captured = baseRequest
        ? await replayGridWithRetries(page, baseRequest, queryArgs, requestedDate)
        : await captureWindowWithRetries(page, queryArgs, requestedDate, gridResponses, state.rows);
      if (!baseRequest) {
        baseRequest = captured.request;
        page.off("response", onGridResponse);
        gridResponses.length = 0;
      }
    } catch (error) {
      state.issues.push(`${direction} from ${requestedDate}: ${error.message}`);
      console.log(`Stopped ${state.route.origin}→${state.route.destination} ${direction}: ${error.message}`);
      const bounds = directionBounds(state.rows, direction);
      state.directions[direction] = {
        ...bounds,
        values: state.rows.filter((row) => row.direction === direction).length,
        reachedStopMonth: false,
        coverageThrough: state.coverageThrough[direction] || bounds.last,
        stopReason: error.message,
      };
      if (/HTTP (401|403|429)|Calendar request replay failed/i.test(error.message) || isAuthenticationError(error)) {
        endpointBlocked = true;
        break;
      }
      continue;
    }

    const normalizedRows = captured.rows
      .map((row) => ({ ...row, direction }))
      .filter((row) => row.date <= targetDate);
    const files = writeGridFiles(
      normalizedRows,
      state.routeArgs,
      captured.data,
      captured.searchDate || requestedDate,
      direction,
    );
    const mongoResult = await saveRowsToMongo(normalizedRows, state.routeArgs);
    state.rows = files.rows;
    const coveredThrough = captured.coveredThrough || normalizedRows.map((row) => row.date).sort().at(-1);
    if (coveredThrough) {
      state.coverageThrough[direction] = [state.coverageThrough[direction], coveredThrough].filter(Boolean).sort().at(-1);
    }
    task.windows++;
    console.log(`Saved ${normalizedRows.length} ${state.route.origin}→${state.route.destination} ${direction} values (${mongoResult.upserted} inserted, ${mongoResult.modified} updated); calendar through ${coveredThrough || "unknown"}.`);

    const directionRows = state.rows.filter((row) => row.direction === direction);
    const bounds = directionBounds(state.rows, direction);
    task.reachedStopMonth = normalizedRows.some((row) => row.date.slice(0, 7) === stopMonth);
    const latestCoverage = state.coverageThrough[direction] || bounds.last;
    let stopReason = null;
    if (task.reachedStopMonth) stopReason = `Captured values for ${stopMonth}; stopping this direction.`;
    else if (!latestCoverage || latestCoverage < task.cursor) stopReason = "The calendar response did not extend the covered date.";
    else if (latestCoverage >= targetDate) stopReason = `Calendar coverage reaches ${targetDate}.`;
    else if (task.windows >= 8) stopReason = "Stopped after 8 calendar windows.";

    if (stopReason) {
      state.directions[direction] = {
        firstDate: bounds.first,
        lastDate: bounds.last,
        values: directionRows.length,
        reachedStopMonth: task.reachedStopMonth,
        coverageThrough: state.coverageThrough[direction],
        stopReason,
      };
      if (!task.reachedStopMonth && !stopReason.startsWith("Calendar coverage reaches")) state.issues.push(`${direction}: ${stopReason}`);
      console.log(`${state.route.origin}→${state.route.destination} ${direction}: ${stopReason}`);
    } else {
      task.cursor = formatIsoDate(addDays(new Date(`${latestCoverage}T00:00:00Z`), 1));
      queue.push(task);
    }
    if (queue.length) await page.waitForTimeout(250);
  }

  if (endpointBlocked) {
    for (const task of queue) {
      const bounds = directionBounds(task.state.rows, task.direction);
      task.state.directions[task.direction] = {
        ...bounds,
        values: task.state.rows.filter((row) => row.direction === task.direction).length,
        reachedStopMonth: false,
        coverageThrough: task.state.coverageThrough[task.direction] || bounds.last,
        stopReason: "Stopped at the first endpoint rejection; saved progress will resume next run.",
      };
    }
  }

  for (const state of routeStates) {
    if (!state.rows.length) continue;
    const result = await saveRowsToMongo(state.rows, state.routeArgs);
    console.log(`${state.route.origin}→${state.route.destination}: final Mongo upsert (${result.upserted} inserted, ${result.modified} updated).`);
  }

  const issues = routeStates.flatMap((state) => state.issues.map((issue) => `${state.route.origin}→${state.route.destination}: ${issue}`));
  const partial = endpointBlocked || routeStates.some((state) => Object.entries(state.directions).some(([direction, result]) =>
    !result.reachedStopMonth && (state.coverageThrough[direction] || result.coverageThrough || result.lastDate || "") < targetDate
  ));
  const result = {
    tripType: args.roundTrip ? "round-trip" : "one-way",
    targetDate,
    routes: routeStates.map((state) => ({
      ...state.route,
      directions: state.directions,
      values: state.rows.length,
      issues: state.issues,
    })),
    values: routeStates.reduce((total, state) => total + state.rows.length, 0),
    partial,
    issues,
  };
  console.log(`Calendar capture result: ${JSON.stringify(result)}`);
  return result;
}

async function runCapture(args) {
  const routes = parseRoutes(args);
  if (routes.length > 1) {
    const today = formatIsoDate(new Date());
    const start = args.dateExplicit ? formatIsoDate(parseUiDate(args.date)) : null;
    const targetDate = start
      ? formatIsoDate(addDays(new Date(`${start}T00:00:00Z`), args.yearDays - 1))
      : formatIsoDate(addDays(new Date(`${today}T00:00:00Z`), args.yearDays));
    const stopMonth = `${Number(today.slice(0, 4)) + 1}-${today.slice(5, 7)}`;
    return runCaptureMulti(args, routes, targetDate, stopMonth);
  }
  args.origin = routes[0].origin;
  args.destination = routes[0].destination;
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const saved = existingGrid(args).saved;
  let rows = saved.rows || [];
  const today = formatIsoDate(new Date());
  const defaultStart = formatIsoDate(addDays(new Date(`${today}T00:00:00Z`), 1));
  const firstStoredUpcomingDate = rows
    .filter((row) => row.direction === "outbound" && row.date >= defaultStart)
    .map((row) => row.date)
    .sort()[0];
  const startDate = args.dateExplicit
    ? formatIsoDate(parseUiDate(args.date))
    : firstStoredUpcomingDate || formatIsoDate(parseUiDate(args.date));
  const targetDate = args.dateExplicit
    ? formatIsoDate(addDays(new Date(`${startDate}T00:00:00Z`), args.yearDays - 1))
    : formatIsoDate(addDays(new Date(`${today}T00:00:00Z`), args.yearDays));
  const stopMonth = `${Number(today.slice(0, 4)) + 1}-${today.slice(5, 7)}`;

  if (rows.length) {
    const result = await saveRowsToMongo(rows, args);
    console.log(`Upserted ${rows.length} saved calendar values into flight_alerts.flights (${result.upserted} inserted, ${result.modified} updated).`);
    if (args.uploadExistingOnly) return { rows: rows.length, targetDate, uploadedExisting: true };
  }

  const context = await openChromeContext(args);
  const page = context.pages()[0] || await context.newPage();
  const gridResponses = [];
  const onGridResponse = async (response) => {
    if (!isGridResponse(response)) return;
    try {
      const text = await response.text();
      const request = response.request();
      const requestHeaders = await request.allHeaders();
      let requestBody = null;
      try { requestBody = request.postDataJSON(); } catch { /* Keep response capture even if the request body is not JSON. */ }
      gridResponses.push({
        status: response.status(),
        data: JSON.parse(text),
        request: { body: requestBody, headers: replayHeaders(requestHeaders) },
      });
      console.log(`Captured calendar-grid response (${text.length} bytes).`);
    } catch (error) {
      console.error(`Could not parse calendar-grid response: ${error.message}`);
    }
  };
  page.on("response", onGridResponse);

  const directions = args.roundTrip ? ["outbound", "inbound"] : ["outbound"];
  const directionResults = {};
  const issues = [];
  let authenticationBlocked = false;
  let baseRequest = null;
  for (const direction of directions) {
    const queryArgs = direction === "inbound"
      ? { ...args, origin: args.destination, destination: args.origin, roundTrip: false }
      : { ...args, roundTrip: false };
    console.log(`Collecting ${direction} calendar: ${queryArgs.origin} → ${queryArgs.destination}`);
    let cursor = startDate;
    let latest = null;
    let windows = 0;
    let stopReason = null;
    let reachedStopMonth = false;
    while (cursor <= targetDate && windows < 8) {
      const requestedDate = formatUiDate(new Date(`${cursor}T00:00:00Z`));
      let captured;
      try {
        captured = baseRequest
          ? await replayGridWithRetries(page, baseRequest, queryArgs, requestedDate)
          : await captureWindowWithRetries(page, queryArgs, requestedDate, gridResponses, rows);
        if (!baseRequest) {
          baseRequest = captured.request;
          page.off("response", onGridResponse);
          gridResponses.length = 0;
        }
      } catch (error) {
        stopReason = error.message;
        console.log(`Stopped ${direction} search at ${requestedDate}: ${stopReason}`);
        if (isAuthenticationError(error)) authenticationBlocked = true;
        break;
      }

      const normalizedRows = captured.rows
        .map((row) => ({ ...row, direction }))
        .filter((row) => row.date <= targetDate);
      const files = writeGridFiles(normalizedRows, args, captured.data, captured.searchDate, direction);
      const mongoResult = await saveRowsToMongo(normalizedRows, args);
      rows = files.rows.filter((row) => row.date <= targetDate);
      const responseDates = normalizedRows.map((row) => row.date).sort();
      const nextLatest = captured.coveredThrough || responseDates.at(-1);
      windows++;
      console.log(`Saved ${normalizedRows.length} ${direction} values (${mongoResult.upserted} inserted, ${mongoResult.modified} updated).`);

      reachedStopMonth = normalizedRows.some((row) => row.date.slice(0, 7) === stopMonth);
      if (reachedStopMonth) {
        stopReason = `Captured values for ${stopMonth}; stopping this direction.`;
        console.log(stopReason);
        break;
      }

      if (!nextLatest || (latest && nextLatest <= latest)) {
        stopReason = "The calendar returned no later values for this direction.";
        console.log(stopReason);
        break;
      }
      latest = nextLatest;
      if (latest >= targetDate) break;
      cursor = formatIsoDate(addDays(new Date(`${latest}T00:00:00Z`), 1));
    }
    if (windows === 8 && latest && latest < targetDate) stopReason = "Stopped after 8 calendar windows.";
    const bounds = directionBounds(rows, direction);
    directionResults[direction] = {
      firstDate: bounds.first,
      lastDate: bounds.last,
      values: rows.filter((row) => row.direction === direction).length,
      reachedStopMonth,
      stopReason,
    };
    if (stopReason) issues.push(`${direction}: ${stopReason}`);
    if (authenticationBlocked) break;
  }

  const incompleteDirection = directions.some((direction) => {
    const result = directionResults[direction];
    return !result?.reachedStopMonth && (!result?.lastDate || result.lastDate < targetDate);
  });
  const result = {
    origin: args.origin,
    destination: args.destination,
    tripType: args.roundTrip ? "round-trip" : "one-way",
    targetDate,
    directions: directionResults,
    values: rows.length,
    partial: incompleteDirection || authenticationBlocked,
    issues,
  };
  console.log(`Calendar capture result: ${JSON.stringify(result)}`);
  return result;
}

class ProcessTreeMemoryMonitor {
  constructor(intervalMs = 500) {
    this.intervalMs = intervalMs;
    this.samples = [];
    this.timer = null;
    this.inFlight = null;
    this.lastError = null;
    this.metric = process.platform === "linux" ? "PSS" : "RSS sum";
  }

  async start() {
    await this.sampleSafely();
    this.timer = setInterval(() => { void this.sampleSafely(); }, this.intervalMs);
    this.timer.unref();
  }

  async sampleSafely() {
    if (this.inFlight) return this.inFlight;
    this.inFlight = this.sample()
      .catch((error) => { this.lastError = error.message; })
      .finally(() => { this.inFlight = null; });
    return this.inFlight;
  }

  async sample() {
    let stdout;
    try {
      ({ stdout } = await execFileAsync("ps", ["-axo", "pid=,ppid=,rss="], { timeout: 5000, maxBuffer: 8 * 1024 * 1024 }));
    } catch (error) {
      this.metric = "Node RSS only";
      this.lastError = error.message;
      this.samples.push({ time: Date.now(), bytes: process.memoryUsage().rss });
      return;
    }
    const processes = stdout.split("\n").map((line) => {
      const [pid, ppid, rssKb] = line.trim().split(/\s+/).map(Number);
      return Number.isFinite(pid) && Number.isFinite(ppid) && Number.isFinite(rssKb)
        ? { pid: String(pid), ppid: String(ppid), rssBytes: rssKb * 1024 }
        : null;
    }).filter(Boolean);
    const byPid = new Map(processes.map((item) => [item.pid, item]));
    const descendants = new Set([String(process.pid)]);
    let changed = true;
    while (changed) {
      changed = false;
      for (const item of processes) {
        if (!descendants.has(item.pid) && descendants.has(item.ppid)) {
          descendants.add(item.pid);
          changed = true;
        }
      }
    }

    const selected = [...descendants].map((pid) => byPid.get(pid)).filter(Boolean);
    let bytes;
    if (process.platform === "linux") {
      const pssValues = await Promise.all(selected.map(async ({ pid, rssBytes }) => {
        try {
          const text = await fsp.readFile(`/proc/${pid}/smaps_rollup`, "utf8");
          const match = /^Pss:\s+(\d+)\s+kB$/m.exec(text);
          return match ? Number(match[1]) * 1024 : rssBytes;
        } catch {
          return rssBytes;
        }
      }));
      bytes = pssValues.reduce((sum, value) => sum + value, 0);
    } else {
      bytes = selected.reduce((sum, item) => sum + item.rssBytes, 0);
    }
    if (!selected.length) bytes = process.memoryUsage().rss;
    this.samples.push({ time: Date.now(), bytes });
  }

  async stop() {
    if (this.timer) clearInterval(this.timer);
    await this.inFlight;
    await this.sampleSafely();
    const maxBytes = Math.max(...this.samples.map((sample) => sample.bytes));
    let weightedBytes = 0;
    let duration = 0;
    for (let index = 0; index < this.samples.length - 1; index++) {
      const elapsed = Math.max(0, this.samples[index + 1].time - this.samples[index].time);
      weightedBytes += this.samples[index].bytes * elapsed;
      duration += elapsed;
    }
    const averageBytes = duration ? weightedBytes / duration : (this.samples.at(-1)?.bytes || 0);
    return {
      metric: this.metric,
      maxMiB: maxBytes / (1024 * 1024),
      averageMiB: averageBytes / (1024 * 1024),
      samples: this.samples.length,
      error: this.lastError,
    };
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const memoryMonitor = new ProcessTreeMemoryMonitor();
  await memoryMonitor.start();
  try {
    const result = await runCapture(args);
    if (result?.uploadedExisting) console.log(`Uploaded ${result.rows} saved values to flight_alerts.flights.`);
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  } finally {
    if (openContext) {
      await openContext.storageState({ path: path.join(CHROME_PROFILE_DIR, "storage-state.json") }).catch(() => {});
    }
    await openContext?.close().catch(() => {});
    await mongoClient?.close().catch(() => {});
    const memory = await memoryMonitor.stop();
    console.log(`Memory use (${memory.metric}, Node + child processes): peak ${memory.maxMiB.toFixed(1)} MiB; time-weighted average ${memory.averageMiB.toFixed(1)} MiB; ${memory.samples} samples${memory.error ? `; sampler note: ${memory.error}` : ""}.`);
  }
}

main();
