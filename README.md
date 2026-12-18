# miles-helper

Award search clients that actually run.

## Iberia Avios

Headed Chrome on Xvfb captures the monthly Avios calendar and writes it to MongoDB.

```bash
node src/clients/iberia.js --origin MAD --destination EZE
```

Credentials come from `AVIOS_USERNAME`, `AVIOS_PASSWORD`, and `MONGO_URL`.

## Alaska Mileage Plan

Guest search against Alaska's public results feed.

```bash
node src/scripts/testAlaska.js SEA SFO 2026-11-15
```

## Avianca LifeMiles

Authenticated search. Needs `LIFEMILES_ID_TOKEN` or `LIFEMILES_REFRESH_TOKEN`, or a saved `.lifemiles-session.json`.

```bash
node src/scripts/testLifemiles.js MAD BOG 2027-01-22
```

Run Alaska and LifeMiles together:

```bash
node src/runLiveAwardSearch.js
```
