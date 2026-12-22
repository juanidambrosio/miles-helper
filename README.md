# miles-helper

Award search clients that actually run.

## Iberia Avios

Headless Camoucat captures round-trip Avios calendars for the default routes and writes them to MongoDB. The Firefox profile lives in `.avios-profile/camoucat` (or `$AVIOS_CHROME_USER_DATA_DIR/camoucat`).

```bash
node src/clients/iberia.js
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
