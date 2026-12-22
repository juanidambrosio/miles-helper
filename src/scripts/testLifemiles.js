const { searchLifeMilesAwards } = require("../clients/lifemiles.js");

const run = async () => {
  const origin = process.argv[2] || "MAD";
  const destination = process.argv[3] || "BOG";
  const date = process.argv[4] || "2027-01-22";

  console.log(`Executing LifeMiles award search (${origin} -> ${destination} on ${date})...\n`);

  try {
    const result = await searchLifeMilesAwards({ origin, destination, date });
    console.log(`Retrieved ${result.totalFlights} flights on Avianca LifeMiles (${result.origin} -> ${result.destination} on ${result.date}):`);
    console.log(JSON.stringify(result.flights, null, 2));
  } catch (err) {
    console.error("Flight Search Request Failed:");
    if (err.response) {
      console.error("Status:", err.response.status);
      console.error("Data:", err.response.data);
    } else {
      console.error(err.message);
    }
  }
};

run();
