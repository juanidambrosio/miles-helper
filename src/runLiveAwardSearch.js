const { searchAlaskaAwards } = require("./clients/alaska.js");
const { searchLifeMilesAwards } = require("./clients/lifemiles.js");

try {
  process.loadEnvFile();
} catch {}

const run = async () => {
  const summary = [];

  console.log("Querying Alaska Airlines live API...");
  const alaskaResult = await searchAlaskaAwards({
    origin: "SEA",
    destination: "SFO",
    date: "2026-11-15",
  });
  console.log(`Retrieved ${alaskaResult.totalFlights} award flights on Alaska Airlines.`);
  summary.push({
    program: alaskaResult.program,
    route: `${alaskaResult.origin} -> ${alaskaResult.destination}`,
    date: alaskaResult.date,
    totalFlightsFound: alaskaResult.totalFlights,
    sampleFlight: alaskaResult.flights[0],
  });

  if (process.env.LIFEMILES_ID_TOKEN || process.env.LIFEMILES_REFRESH_TOKEN) {
    console.log("\nQuerying Avianca LifeMiles...");
    try {
      const lmResult = await searchLifeMilesAwards({ origin: "MAD", destination: "BOG", date: "2027-01-22" });
      console.log(`Retrieved ${lmResult.totalFlights} award itineraries on Avianca LifeMiles.`);
      summary.push({
        program: lmResult.program,
        route: `${lmResult.origin} -> ${lmResult.destination}`,
        date: lmResult.date,
        totalFlightsFound: lmResult.totalFlights,
        sampleFlight: lmResult.flights[0],
      });
    } catch (error) {
      console.log(`LifeMiles query failed: ${error.message}`);
    }
  }

  console.log("\n=== Live Award Search Summary ===");
  console.log(JSON.stringify(summary, null, 2));
};

run().catch(console.error);
