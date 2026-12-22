const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";

const searchAlaskaAwards = async ({ origin = "SEA", destination = "SFO", date = "2026-11-15" } = {}) => {
  const url = `https://www.alaskaair.com/search/results/__data.json?O=${origin}&D=${destination}&A=1&C=0&L=0&OD=${date}&RT=false&ShoppingMethod=onlineaward`;
  const res = await fetch(url, {
    headers: { "User-Agent": UA, "Accept": "application/json" }
  });

  if (!res.ok) {
    throw new Error(`Alaska HTTP error ${res.status}`);
  }

  const text = await res.text();
  const lines = text.split("\n").filter(Boolean);
  if (lines.length < 3) {
    throw new Error("Unexpected response structure from Alaska");
  }

  const chunk = JSON.parse(lines[2]);
  const pool = chunk.data;
  const root = pool[0];
  const rows = pool[root.rows] || [];

  const results = [];

  for (const rowIndex of rows) {
    const row = pool[rowIndex];
    if (!row) continue;

    const segmentIndices = pool[row.segments] || [];
    if (segmentIndices.length === 0) continue;

    const firstSeg = pool[segmentIndices[0]];
    if (!firstSeg) continue;

    const lastSeg = pool[segmentIndices[segmentIndices.length - 1]];

    const solutionsObj = pool[row.solutions] || {};
    const cabins = {};

    for (const [solKey, solIdx] of Object.entries(solutionsObj)) {
      const sol = pool[solIdx];
      if (sol) {
        cabins[solKey.toLowerCase()] = {
          miles: pool[sol.atmosPoints],
          taxes: pool[sol.grandTotal],
          currency: "USD",
          seatsRemaining: pool[sol.seatsRemaining]
        };
      }
    }

    results.push({
      origin: pool[row.origin],
      destination: pool[row.destination],
      departureTime: pool[firstSeg.departureTime],
      arrivalTime: pool[lastSeg.arrivalTime],
      duration: pool[row.duration],
      stops: segmentIndices.length - 1,
      cabins
    });
  }

  return {
    program: "Alaska Mileage Plan",
    airline: "Alaska Airlines",
    alliance: "Oneworld",
    origin,
    destination,
    date,
    totalFlights: results.length,
    flights: results
  };
};

module.exports = { searchAlaskaAwards };
