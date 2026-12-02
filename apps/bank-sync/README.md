# Bank sync (local app)

Fetches transactions from Israeli bank and credit-card websites on **your own computer** and uploads them to the Financial-Management API. Your bank credentials are stored encrypted on this computer only and are never sent to the server. This app is never deployed.

Supported in v1: **Discount** (bank), **Isracard** and **Max** (cards). Providers that need an SMS/OTP code are not supported.

## Requirements

- Node **22.22.2 or newer** (checked at startup).
- Google Chrome or Microsoft Edge installed (no browser is downloaded). If it is not found, set `FM_BROWSER_PATH` to the browser executable.
- A household account with role **admin** or **owner** in the web app.

## Run

From the repo root:

```sh
pnpm install
pnpm --filter @financial-management/shared build
pnpm --filter @financial-management/bank-sync local    # runs from source with tsx
# or: pnpm --filter @financial-management/bank-sync build && pnpm --filter @financial-management/bank-sync start
```

On Windows you can instead double-click `apps/bank-sync/start-bank-sync.cmd` (or a desktop shortcut to it). It sets `FM_API_ORIGIN` to the production Render API (edit the line at the top if yours differs), wakes the API, builds `shared` and starts the app.

The app prints a URL like `http://127.0.0.1:5199/?t=...` and opens it in your browser. Keep the terminal open while you use it; press Ctrl+C to stop (this also locks the vault).

## Use

1. **כספת מקומית:** create a vault passphrase (first run) or unlock it. The passphrase is not stored and cannot be recovered; if you lose it, delete `vault.enc.json` and start over.
2. **חיבור לשרת:** enter the API URL (for production, the Render URL), your email and app password. Only the session token (valid 30 days) is kept, inside the vault.
3. **פרטי כניסה:** save credentials for each provider you use.
4. **סנכרן עכשיו:** scrapes each provider once and uploads the results.
5. New account/card numbers appear in the web app under **עוד > סנכרון בנקים** (`/sync`). Link each one to an app account (or hide it), then sync again: the app re-scans the same window until every account is linked, so nothing is lost.

Discount: if the bank refuses one account (e.g. closed, savings or no permission), the other accounts are still synced and the report lists the refused account's last 4 digits. (The scraper library alone would fail the whole bank, and it still calls Discount's retired `lastTransactions/<id>/Date` endpoint, which always answers "אין אפשרות לבצע את הפעולה". `src/discount.ts` replaces only its per-account fetch with the current `lastTransactions/transactions/<id>/ByDate` endpoint, following upstream PR #1194; the login is the library's. Drop it once the library ships that fix.)

## Excel export

Every sync also saves the scraped transactions to an Excel file (`bank-sync-YYYY-MM-DD_HHmm.xlsx`) in `Documents/fm-bank-sync-exports` (override with `FM_BANK_SYNC_EXPORT_DIR`). The page shows the file path after the sync. The file is written even if the upload to the server fails. It has two sheets:

- **חשבון בנק** (Discount): `תאריך ערך`, `זכות` (income), `חובה` (expense), `תאור`, `אסמכתא`.
- **כרטיסי אשראי** (Isracard, Max): `תאריך רכישה`, `שם בית עסק`, `סכום עסקה` (original currency), `סכום לחיוב`, `מספר שובר`, `פרוט` (installments, foreign currency, memo). Each card's rows sit under a bold row with the card number (`כרטיס 1234`); a purchase is positive and a refund negative.

Pending transactions are left out. A CSV file can hold only one table, so the export is `.xlsx`. The file is not encrypted: it holds your transactions and card numbers as the provider returns them (usually the last 4 digits; no bank account numbers), so keep that folder private.

Each sync scans a date range picked on the page ("מתאריך" / "עד תאריך"). It is prefilled with the suggested range: 90 days back on a provider's first sync, later 14 days before its last successful sync, up to today ("איפוס לטווח המוצע" restores it). The range can reach back at most one year (what the providers serve) and cannot end in the future. The scraper library always fetches up to today, so rows after the end date are dropped before the upload and the Excel export (Discount's own request already stops at the end date). A sync moves the per-provider resume point only when its range starts on or before the suggested start and ends today; a range in the past leaves it where it was. Re-syncing never creates duplicates. If you imported CSV files earlier, start the range after your last CSV import: bank sync does not dedupe against CSV rows.

## Data and environment

Local data (encrypted `vault.enc.json`, non-secret `config.json`) lives in:

- Windows: `%APPDATA%\fm-bank-sync`
- macOS: `~/Library/Application Support/fm-bank-sync`
- Linux: `~/.config/fm-bank-sync`

Optional env vars: `FM_SYNC_PORT` (default 5199; a free port is used if busy), `FM_BROWSER_PATH`, `FM_SHOW_BROWSER=1` (show the browser window, e.g. to debug a provider), `FM_SCRAPER_DEBUG=1` (print the scraper's error type and message to this terminal when a provider fails), `FM_BANK_SYNC_DIR` (data dir override), `FM_BANK_SYNC_EXPORT_DIR` (Excel export folder), `FM_API_ORIGIN` (default API URL on the page).

## Security model

- The server listens on `127.0.0.1` only, rejects other `Host` headers, and requires a per-launch token on every API call from the page.
- Credentials are write-only: the page only shows whether they are saved.
- Credentials and the session token are never logged. The scraper runs without debug output or screenshots.
- The app does no money logic: it sends signed amounts as decimal strings and the API decides type, dates, dedupe and balances.

## Development

```sh
pnpm --filter @financial-management/bank-sync typecheck
pnpm --filter @financial-management/bank-sync test   # scraper is mocked; no browser or bank login
pnpm --filter @financial-management/bank-sync lint
```
