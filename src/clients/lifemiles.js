import axios from "axios";
import { readFile, writeFile } from "fs/promises";
import { fileURLToPath } from "url";
import { dirname, join } from "path";

try {
  process.loadEnvFile();
} catch {}

const currentDir = dirname(fileURLToPath(import.meta.url));
const SESSION_FILE_PATH = join(currentDir, "../../.lifemiles-session.json");
const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.0.1 Safari/605.1.15";

let memorySession = null;

const loadSession = async () => {
  if (memorySession) {
    return memorySession;
  }
  try {
    const raw = await readFile(SESSION_FILE_PATH, "utf-8");
    memorySession = JSON.parse(raw);
    return memorySession;
  } catch {
    return null;
  }
};

const saveSession = async (session) => {
  memorySession = session;
  try {
    await writeFile(SESSION_FILE_PATH, JSON.stringify(session, null, 2), "utf-8");
  } catch {}
};

export const getLifeMilesTokens = async (refreshToken) => {
  const tokenToUse = refreshToken || (await loadSession())?.refreshToken || process.env.LIFEMILES_REFRESH_TOKEN || process.env.LIFEMILES_ID_TOKEN;

  if (!tokenToUse) {
    throw new Error("A refresh token is required to obtain fresh LifeMiles tokens.");
  }

  const url = "https://sso.lifemiles.com/auth/realms/lifemiles/protocol/openid-connect/token";
  const params = new URLSearchParams({
    client_id: "lm-prd",
    grant_type: "refresh_token",
    refresh_token: tokenToUse
  });

  const response = await axios.post(url, params.toString(), {
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      "Accept": "*/*",
      "Origin": "https://www.lifemiles.com",
      "User-Agent": UA,
      "Sec-Fetch-Site": "same-site",
      "Sec-Fetch-Mode": "cors",
      "Sec-Fetch-Dest": "empty"
    }
  });

  const data = response.data;
  const now = Date.now();
  const idToken = data.id_token || data.access_token;
  const newRefreshToken = data.refresh_token || tokenToUse;
  const idTokenExpiresAt = now + Math.max(0, (Number(data.expires_in) - 30) * 1000);
  const refreshTokenExpiresAt = now + Math.max(0, (Number(data.refresh_expires_in) - 60) * 1000);

  const updatedSession = {
    idToken,
    refreshToken: newRefreshToken,
    idTokenExpiresAt,
    refreshTokenExpiresAt
  };

  await saveSession(updatedSession);

  process.env.LIFEMILES_ID_TOKEN = idToken;
  process.env.LIFEMILES_REFRESH_TOKEN = newRefreshToken;

  return data;
};

export const resolveLifeMilesIdToken = async (forceRefresh = false) => {
  const session = await loadSession();

  if (!forceRefresh && session?.idToken && session.idTokenExpiresAt && Date.now() < session.idTokenExpiresAt) {
    return session.idToken;
  }

  const candidateToken = session?.refreshToken || process.env.LIFEMILES_REFRESH_TOKEN || process.env.LIFEMILES_ID_TOKEN;

  if (candidateToken) {
    try {
      const parts = candidateToken.split(".");
      if (parts.length === 3) {
        const payload = JSON.parse(Buffer.from(parts[1], "base64").toString("utf8"));
        if (!forceRefresh && payload.typ === "ID" && payload.exp && Math.floor(Date.now() / 1000) < payload.exp - 30) {
          return candidateToken;
        }
      }
    } catch {}

    const tokenData = await getLifeMilesTokens(candidateToken);
    return tokenData.id_token || tokenData.access_token;
  }

  throw new Error("Neither LIFEMILES_ID_TOKEN nor LIFEMILES_REFRESH_TOKEN is set in environment or session cache.");
};

export const searchLifeMilesAwards = async ({ idToken, origin = "MAD", destination = "BOG", date = "2027-01-22" } = {}) => {
  let token = idToken;
  if (!token) {
    token = await resolveLifeMilesIdToken();
  }

  const url = "https://api.lifemiles.com/svc/air-redemption-find-flight-private";
  const authHeader = token.startsWith("Bearer ") ? token : `Bearer ${token}`;

  const payload = {
    internationalization: {
      language: "en",
      country: "wr",
      currency: "usd"
    },
    currencies: [
      {
        currency: "USD",
        decimal: 2,
        rateUsd: 1
      }
    ],
    passengers: 1,
    od: {
      orig: origin,
      dest: destination,
      departingCity: "Madrid",
      arrivalCity: "Bogota",
      depDate: date,
      depTime: ""
    },
    filter: false,
    codPromo: null,
    idCoti: "767083592285998626",
    officeId: "",
    ftNum: "",
    discounts: [],
    promotionCodes: [],
    context: "D",
    ipAddress: "81.202.71.33",
    channel: "COM",
    cabin: "1",
    itinerary: "OW",
    odNum: 1,
    usdTaxValue: "0",
    getQuickSummary: false,
    ods: "",
    searchType: "SMR",
    searchTypePrioritized: "AVH",
    sch: {
      schHcfltrc: "nOeE2DxBETNr6L7Pbr+l0EpvbqmNCiVHNKHqS5xob4M=",
      schLmidLtrc: "YqcCOmOlViE0mJERtnuYQRCexQ8M6cMm64+qSVtYVDk=",
      schPIR: "i1bjxYAv63/Tc/dz1h2Co9VfUtqiqUfveLZGhCJmjLo=",
      schPcFlt: "ogkJiczlqtTcDgrXy5j/hA==",
      schTr: "ogkJiczlqtTcDgrXy5j/hA=="
    },
    posCountry: "ES",
    odAp: [
      {
        org: origin,
        dest: destination,
        cabin: 1
      }
    ],
    suscriptionPaymentStatus: "",
    paxNumByType: {
      INF: 0,
      CHD: 0,
      YTH: 0,
      ADT: 1
    }
  };

  const executeRequest = async (activeAuthHeader) => {
    return await axios.post(url, payload, {
      headers: {
        "Content-Type": "application/json",
        "Accept": "application/json",
        "Authorization": activeAuthHeader,
        "Origin": "https://www.lifemiles.com",
        "User-Agent": UA,
        "realm": "lifemiles",
        "Sec-Fetch-Site": "same-site",
        "Sec-Fetch-Mode": "cors",
        "Sec-Fetch-Dest": "empty"
      }
    });
  };

  let response;
  try {
    response = await executeRequest(authHeader);
  } catch (err) {
    if (err.response && (err.response.status === 401 || err.response.status === 403)) {
      const refreshedToken = await resolveLifeMilesIdToken(true);
      const refreshedAuthHeader = refreshedToken.startsWith("Bearer ") ? refreshedToken : `Bearer ${refreshedToken}`;
      response = await executeRequest(refreshedAuthHeader);
    } else {
      throw err;
    }
  }

  const trips = response.data?.tripsList || [];
  const flights = trips.map((trip) => {
    const detail = trip.flightsDetail?.[0] || {};
    const economyPrice = trip.lowestPriceByCabin?.find((p) => p.cabinCode === "1");
    const businessPrice = trip.lowestPriceByCabin?.find((p) => p.cabinCode === "2");

    return {
      flightNumber: `${detail.marketingCompany} ${detail.flightNumber}`,
      origin: trip.departingCityCode,
      destination: trip.arrivalCityCode,
      departureTime: trip.departingTime,
      arrivalTime: trip.arrivalTime,
      duration: trip.duration,
      stops: trip.numberOfStops,
      cabins: {
        economy: economyPrice
          ? {
              miles: Number(economyPrice.miles),
              taxes: Number(economyPrice.usdTaxValue),
              currency: "USD"
            }
          : null,
        business: businessPrice
          ? {
              miles: Number(businessPrice.miles),
              taxes: Number(businessPrice.usdTaxValue),
              currency: "USD"
            }
          : null
      }
    };
  });

  return {
    program: "Avianca LifeMiles",
    airline: "Avianca",
    alliance: "Star Alliance",
    origin,
    destination,
    date,
    totalFlights: flights.length,
    flights,
    raw: response.data
  };
};
