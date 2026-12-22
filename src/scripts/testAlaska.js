const { searchAlaskaAwards } = require("../clients/alaska.js");

const run = async () => {
  const origin = process.argv[2] || "SEA";
  const destination = process.argv[3] || "SFO";
  const date = process.argv[4] || "2026-11-15";

  console.log(`Executing Alaska Mileage Plan live search (${origin} -> ${destination} on ${date})...\n`);

  try {
    const result = await searchAlaskaAwards({ origin, destination, date });
    console.log(`Retrieved ${result.totalFlights} flights on Alaska Airlines:`);
    console.log(JSON.stringify(result.flights.slice(0, 10), null, 2));
  } catch (err) {
    console.error("Alaska search failed:", err.message);
  }
};

run();
