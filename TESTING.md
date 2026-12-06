# Testing

## Requirements

- Node.js 20 and npm (the repository includes `package-lock.json`)
- Python 3.11 and pip

The backend tests use dependencies from `server/requirements.txt`. Tests mock provider HTTP clients and use deterministic fixtures; they do not require production credentials, live APIs, or scraping.

## Run checks locally

From the project root:

```powershell
npm ci
npm run lint
npm test
npm run build
python -m pip install -r server/requirements.txt
python -m unittest discover -s server\tests -v
```

`npm run lint` currently runs the TypeScript compiler (`tsc --noEmit`), rather than a separate style linter.

## Run a specific test

Frontend tests use Node's built-in test runner through `tsx`:

```powershell
npx tsx --test src/lib/apiClient.test.ts
```

Run one backend test by filtering discovery:

```powershell
python -m unittest discover -s server\tests -p test_api_reliability.py -k test_valid_provider_route_is_cached -v
```

## Coverage and failure guidance

Frontend tests cover API URL/request-key behavior, JSON and HTTP errors, timeout and abort behavior, request deduplication, stale location selection, truthful data-status mapping, UrbanPulse form validation, submission success/failure, category/status/search/sort behavior, date formatting, and support API behavior. Backend tests use reusable deterministic fixtures and mocked HTTP clients to cover provider success, missing-credential demo responses, provider timeouts/invalid payloads, validation and security controls, reservoir last-known-good snapshot preservation and scrape deduplication, travel cache/quota behavior, and UrbanPulse persistence, filtering, pagination, duplicate handling, support, status permissions, rate limits, and status history.

When a test fails, first inspect the failing assertion and traceback. Provider tests use fake clients, so failures usually indicate a changed response contract or regression rather than provider availability. Do not add real credentials to make tests pass. The current suite does not render the complete React dashboard in a browser; browser-level navigation, Leaflet cleanup, and visual loading/error-state checks remain manual follow-up coverage.

## GitHub Actions

`.github/workflows/ci.yml` runs on pushes to `main` and pull requests targeting `main`. Separate frontend and backend jobs install reproducible dependencies, run the available type-check and test commands, and build the frontend. The workflow does not use production secrets or call external providers.
