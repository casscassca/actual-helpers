# actual-helpers

Helper jobs that feed [BooBoo Budget](https://ynab.jassie.us), a self-hosted Actual Budget instance, with balances and transactions from banks and a few other sources.

They run in Docker on the UGREEN NAS Alfred:

- Host path: `/volume1/docker/actual-helpers`
- Container name: `actual-helpers`
- App directory inside the container: `/usr/src/app`
- Image: `ghcr.io/casscassca/actual-helpers:latest`

`docker-compose.yml` mounts only `./cache` and `./data` as app data, plus Plaid config and rclone config from the host home directory. Job code is baked into the image. Editing a file under `jobs/` on the NAS does not change what the container runs until you rebuild or pull a new image and recreate the container.

Copy `example.env` to `.env` in this directory and fill in values. Never commit `.env`.

## Schedule

`run.sh` is the single cron entrypoint. It chooses jobs from the calendar day on the host that invokes it:

| When | Jobs |
| --- | --- |
| Every run | `simplefin`, `guideline`, `plaid`, `questrade`, then `backup` |
| 1st of the month | `interest` as well |
| 5th and 20th | `zestimate`, `servicemac`, `finley`, `cadhome` as well |

The exact host crontab is not in this repository. An older README, from when this ran on a Pi, used 05:00. Confirm the current crontab on Alfred if you need the precise time. The 1st, 5th, and 20th follow whatever timezone that host uses.

If a job exits non-zero, or its output matches certain error strings (including `ACCOUNT_NEEDS_ATTENTION`, `need re-authentication`, `token exchange failed`, `all tokens failed`, and `sync completed with errors`), `run.sh` posts a Home Assistant notification titled "Budget Sync" to `notify/mobile_app_pixel`. That notify call uses `HA_TOKEN` and a hardcoded local address, `http://192.168.5.166:8123`. It does not use `HA_URL`.

## Helpers

| Script | What it does | How it finds accounts | Schedule | Env vars |
| --- | --- | --- | --- | --- |
| `jobs/simplefin.js` | Calls Actual's built-in SimpleFIN bank sync for each open linked account. Retries once after 30 seconds. Then stamps `last_updated` and the sync prefix from whether `last_sync` is within the last 10 minutes. | Open accounts whose `account_sync_source` is `simpleFin`. Linking and relinking happen in Actual, not in this job. | Daily | Actual server vars only. `SIMPLEFIN_CREDENTIALS` appears in the Dockerfile but this job does not read it. |
| `jobs/guideline.js` | Logs into Guideline with email, password, and TOTP, reads `CurrentBalanceSummary` over GraphQL, and writes `balance_current` (cents). | Prefers an open account whose note contains `guideline:`. Otherwise uses an open account named `Guideline` (ignoring a leading sync prefix). | Daily | `GUIDELINE_EMAIL`, `GUIDELINE_PASSWORD`, `GUIDELINE_TOTP_SECRET` (the TOTP seed, not a one-time code, and not a `op://` reference). Optional: `GUIDELINE_ACCOUNT_NUMBER` (has a default in the script if unset). |
| `jobs/plaid.js` | Thin wrapper around `plaid/index.js`. With no arguments it runs `import`: pulls Plaid transactions and balances and writes them to mapped Actual accounts. | Mapping lives in the Plaid config file, not in Actual account notes. See [Plaid](#plaid). | Daily (`import`) | Plaid and Actual vars, plus `APP_PORT`, `APP_BIND_ADDRESS`, `APP_URL`. See [Environment variables](#environment-variables). |
| `jobs/questrade.js` | Fetches CAD `totalEquity` for mapped Questrade accounts and writes `balance_current`. Refresh tokens are rotated on every use and saved under `data/`. | Hard-coded by Questrade account number (last four digits) to an Actual account name, ignoring a leading sync prefix. See the table below. | Daily | `CASS_QUESTRADE`, `JASON_QUESTRADE` (seed refresh tokens only; after the first successful run the file in `data/` is used first). |
| `jobs/interest.js` | Adds a cleared interest transaction using the payee `INTEREST_PAYEE_NAME` (default `Loan Interest`). If the note also has `balance_update:true`, it updates `balance_current` too. | Every open account whose note has both `interestRate:` and `interestDay:`. | 1st | `INTEREST_PAYEE_NAME` (optional) |
| `jobs/zestimate.js` | Fetches a Zillow Zestimate through HasData, optionally applies `sellingCostAdjustment`, and writes `balance_current`. If a listing has no Zestimate, the job marks that account `Ｘ` (only if it already uses a prefix) and exits non-zero so `run.sh` sends an alert. | Open accounts whose note contains `zestimate:` followed by a Zillow property URL. | 5th and 20th | `HASDATA_API_KEY`. `ZESTIMATE_PAYEE_NAME` is in `example.env` but this job does not use it (it does not post a transaction). |
| `jobs/servicemac.js` | Logs in to the ServiceMac portal with headless Chromium (Playwright) through Valon's Auth0 login at `id.valon.com`, captures the access token, fetches unpaid principal from Valon GraphQL, and writes `balance_current` as a negative number of cents. On a login failure it saves `cache/servicemac-fail.png`. | Every open account whose note contains `servicemac:`. | 5th and 20th | `SERVICEMAC_EMAIL`, `SERVICEMAC_PASSWORD`, `SERVICEMAC_TENANT_SID`, `SERVICEMAC_LOAN_SID`. Optional: `SERVICEMAC_LOGIN_URL` (default `https://lakeview.servicemacusa.com/homeowner/servicemac/login`). `SERVICEMAC_BORROWER_SID` is in `example.env` but this job does not use it. |
| `jobs/finley.js` | Reads Finley's odometer from Home Assistant, prices a trade-in (or private-party) value from KBB, writes `balance_current`, and stores `mileage:` plus `last_updated:` on the account note. | The open account named `Finley` (ignoring a leading sync prefix). Not a note key. | 5th and 20th | `HA_URL`, `HA_TOKEN`, `FINLEY_KBB_URL`. Optional: `FINLEY_ODOMETER_ENTITY` (default `sensor.finley_odometer`), `FINLEY_PRICE_TYPE`, `FINLEY_CONDITION`. `FINLEY_KBB_URL` must include `vehicleid`. Prefer `zipcode=` on that URL; `statecode=` alone is filled in as that state's capital ZIP. |
| `jobs/cadhome.js` | Does not fetch a home value itself. It reads bot-written tags on the account note (`value:` and `last_fetched:`, expected on the 1st and 15th) and, if `last_fetched` is newer than `last_updated`, writes `balance_current`. | The open account named `CAD Home Value` (ignoring a leading sync prefix). | 5th and 20th | Actual server vars only. |
| `jobs/backup.js` | Exports the budget as a zip with the Actual API, copies it to Google Drive with rclone, and deletes remote zips older than `BACKUP_KEEP_DAYS` (default 30; `0` keeps all). Filenames look like `backup.<sync-id>.YYYYMMDD.zip`, with the date in America/Chicago. | The budget from `ACTUAL_SYNC_ID` or `ACTUAL_BUDGET_ID`. | Daily, last in `run.sh` | `RCLONE_REMOTE` (default `gdrive`), `RCLONE_REMOTE_DIR` (default `backups/actual`), `BACKUP_KEEP_DAYS`. The container expects the host rclone config at `~/.config/rclone`, mounted into `/home/node/.config/rclone`. |

Unused scripts under `_unused/` (`kbb.js`, `rentcast.js`, `sync-bitcoin.js`, `sync-crypto.js`, `track-investments.js`) are not wired into `run.sh`. The image still installs Chrome and ChromeDriver, but no job in `jobs/` uses Selenium. ServiceMac uses Playwright's own headless Chromium, installed in the Dockerfile; keep that version in sync with `playwright` in `package.json`.

### Interest note tags

All of these live on the Actual account note:

- `interestRate:` (required), as a decimal such as `0.065`
- `interestDay:` (required), the day of the month to date the interest transaction
- `interest:` (optional): `monthly` (default), `daily`, `daily-simple`, or `actual`
- `balance_update:true` (optional): also update `balance_current` and set the sync prefix

### Zestimate note tags

- `zestimate:` followed by the Zillow property URL (no spaces; the parser takes the first token)
- `sellingCostAdjustment:` (optional) a fraction subtracted from the Zestimate, for example `0.06` for 6%

### Questrade account map

This map is hard-coded in `jobs/questrade.js`. Unmapped Questrade accounts are skipped and logged.

| Login | Env seed | Token file | Last four digits | Actual account name |
| --- | --- | --- | --- | --- |
| Cass | `CASS_QUESTRADE` | `data/questrade-token-cass.json` | `0243` | `CAD Cass RSP` |
| Jason | `JASON_QUESTRADE` | `data/questrade-token-jason.json` | `0517` | `CAD Jason RSP` |

If both the stored token and the env seed fail, generate a new refresh token in the Questrade API Centre, put it in the env var, and delete that user's token file.

## Plaid

Daily import is `node jobs/plaid.js`, which defaults to the `import` command. Interactive commands go through the same wrapper:

| Command | What it does |
| --- | --- |
| `import` | Sync mapped accounts (the daily default) |
| `setup` | Link banks in a browser, then map Plaid accounts to Actual accounts |
| `ls` | List accounts already mapped to Actual, and Plaid accounts that are linked but not mapped |
| `status` | Check each Plaid Item and print OK or an error code |
| `update` | Re-authenticate an existing bank in Plaid update mode, reusing the same Item |
| `check` | Compare Actual register balances to Plaid balances and error if they differ |
| `config` | Print the path of the Plaid config file |

Optional flags: `--account` / `-a` to import one Actual account name, `--since` / `-s` as `yyyy-MM-dd`, and `--user` / `-u` to load a different config. If `--since` is omitted, import starts from the earlier of the account's last import (or last Actual transaction date) and seven days ago, through today. (The CLI help text still says "beginning of current month"; that is not what the code does.)

Mappings and access tokens are stored in a [Conf](https://github.com/sindresorhus/conf) file, not in Actual account notes. Inside the container that file lives under `/home/node/.config/actualplaid-cli-nodejs/`, which is mounted from `${HOME}/.config/actualplaid-cli-nodejs` on the host. The default config name is `default_production.json` when `PLAID_ENV=production`. On first use for a given user, `setup` / `import` will ask for the budget Sync Id and save it in that file as `budget_id`. That value is separate from `ACTUAL_SYNC_ID` in `.env`, though they should be the same budget.

Investment accounts: if the Plaid account type is `investment`, or the Actual account note contains `#Investment`, transactions are not imported and only `balance_current` is updated.

### Link a new institution

1. Run setup in an interactive container terminal (see [Manual re-runs](#manual-re-runs) and the port note below).
2. Confirm you want to use a Plaid Link (Link count is limited on some Plaid plans).
3. Open the printed URL, log into the bank in Plaid Link, then return to the CLI and say you are done linking.
4. Choose which Actual accounts to sync, and which Plaid account maps to each one.

### Add an account at a bank that is already linked

1. Run `update` with the bank name. That refreshes the accounts Plaid still shares for that Item and writes any new ones into the config, without consuming another Plaid Item.
2. Run `setup`. It will list Plaid accounts that are not yet mapped to Actual and let you map them.

If you instead tell `setup` to "re-link or add extra" and complete a normal (non-update) Link flow, Plaid may create a new Item, which can use up a slot.

### Re-login an expired Item

`import` and `status` will report when a bank needs re-authentication (Plaid error `ITEM_LOGIN_REQUIRED`). Repair it with `update` and the bank name, for example `TD Canada Trust`. Finish the browser flow. The existing access token stays valid and no new Item is created. A later successful `import` will clear a failure prefix on mapped accounts that already use one.

### Reaching the Link UI from Docker

`docker-compose.yml` does not publish any ports. `example.env` sets `APP_PORT=3001`, `APP_BIND_ADDRESS=127.0.0.1`, and `APP_URL=http://localhost`. If those values are in `.env`, the Link server listens only inside the container, and `better-opn` cannot usefully open a browser there.

Before `setup` or `update`, temporarily publish the port (and, if you will open the page from another machine, bind to `0.0.0.0` and set `APP_URL` to a URL you can actually open, or use an SSH tunnel to the published port). The `config.js` default port is `3000` if `APP_PORT` is unset, so go by whatever is in `.env`.

## Manual re-runs

Run these on Alfred from the helpers directory. Date-gated jobs only run from `run.sh` on the 1st, 5th, or 20th; to force one of those, run that script directly.

Re-run one job:

```
cd /volume1/docker/actual-helpers
sudo docker exec actual-helpers node jobs/simplefin.js
```

Replace `simplefin.js` with `guideline.js`, `plaid.js`, `questrade.js`, `interest.js`, `zestimate.js`, `servicemac.js`, `finley.js`, `cadhome.js`, or `backup.js`.

Plaid helpers (add `-it` for `setup` and `update`, which are interactive):

```
cd /volume1/docker/actual-helpers
sudo docker exec actual-helpers node jobs/plaid.js status
sudo docker exec actual-helpers node jobs/plaid.js ls
sudo docker exec -it actual-helpers node jobs/plaid.js setup
sudo docker exec -it actual-helpers node jobs/plaid.js update "TD Canada Trust"
sudo docker exec actual-helpers node jobs/plaid.js import
sudo docker exec actual-helpers node jobs/plaid.js check
sudo docker exec actual-helpers node jobs/plaid.js config
```

Run the whole `run.sh` suite (still honors the calendar day):

```
cd /volume1/docker/actual-helpers
sudo ./run.sh
```

From a shell already inside the container:

```
cd /usr/src/app && node jobs/simplefin.js
```

To confirm rclone can see Drive backups:

```
sudo docker exec actual-helpers rclone lsd gdrive:backups/actual
```

Change `gdrive` if `RCLONE_REMOTE` is set to something else.

## Logs

`run.sh` appends all job output to `budget-sync.log` in the same directory as the script. On Alfred that is `/volume1/docker/actual-helpers/budget-sync.log`. The file is on the host, not inside the container.

Each run starts with a date banner. Example:

```
cd /volume1/docker/actual-helpers
grep -n -E "=== |ServiceMac|Valon|Guideline|Plaid|Questrade|Finley" budget-sync.log | tail -n 80
```

## Status markers

Some jobs rename an Actual account with a `✓` prefix on success or a `Ｘ` prefix on failure. A successful re-run of that job is what clears a failure mark. Do not rename the account by hand to add or remove these prefixes.

Behavior is not the same in every job:

- `simplefin`, `guideline`, `plaid`, `questrade`, `servicemac`, and `zestimate` only change a name that already starts with `✓` or `Ｘ`. They will not add a prefix to a plain account name.
- `finley` and `cadhome` always set a prefix when they run.
- `interest` sets a prefix only when the note has `balance_update:true`, and it will add one if it was missing.

Successful jobs also write or refresh a `last_updated:` stamp on the account note (Central Time). Finley also writes `mileage:`.

## Updating and rebuilding

Job code comes from the image. After you change a job, either push to `main` (which builds `ghcr.io/casscassca/actual-helpers:latest` for `linux/amd64` and has a self-hosted runner pull it on Alfred) or build locally.

Always pass `HOME=$HOME` when you run `docker compose` with `sudo`, so the Plaid and rclone mounts use your home directory rather than `/root`.

Pull the published image and recreate the container:

```
cd /volume1/docker/actual-helpers
sudo HOME=$HOME docker compose pull
sudo HOME=$HOME docker compose up -d --force-recreate
```

Build locally, then recreate:

```
cd /volume1/docker/actual-helpers
sudo HOME=$HOME docker compose build
sudo HOME=$HOME docker compose up -d --force-recreate
```

After an Actual server update, helpers may fail with migration or API version errors. Recreate the helpers container as above so they pick up a matching `@actual-app/api` (the Dockerfile installs `latest` at image build time). The GitHub workflow also has a scheduled job that pulls and restarts Actual itself under `/volume1/docker/actual`.

The deploy workflow on `main` runs `docker compose up -d` without `--force-recreate` and without setting `HOME`. Prefer the commands above when you need a clean remount.

The container entrypoint is `tail -f /dev/null`; it stays up so you can `docker exec` into it. There is no long-running job process inside the container besides what `run.sh` or you start.

## Troubleshooting

**ServiceMac login fails.** Valon moved borrower login from Firebase to Auth0 (`id.valon.com`) in September 2026 and does not allow a direct password grant, so the job logs in through the portal with headless Chromium each run. When it fails it prints the reason, marks the mortgage account `Ｘ` (if it already uses a prefix), and saves a screenshot of the last page to `cache/servicemac-fail.png` on the host.

- `Valon login failed: Wrong email or password`: fix `SERVICEMAC_EMAIL` / `SERVICEMAC_PASSWORD` in `.env`, then recreate the container.
- `Valon login needs MFA / verification`: Valon asked for a code. The job cannot answer MFA; turn it off for this login or sign in once by hand, then re-run.
- `Timed out waiting for the Valon access token`: open the screenshot to see where it stopped. If the portal's login page changed, update the selectors in `jobs/servicemac.js` (or `SERVICEMAC_LOGIN_URL`).
- `Valon GraphQL: ...`: login worked but the API call failed. Check `SERVICEMAC_TENANT_SID` and `SERVICEMAC_LOAN_SID`.
- `Executable doesn't exist` / browser launch errors: the image is missing Playwright Chromium. Rebuild or pull the image and recreate the container.

**Plaid login expired.** `status` or `import` will say the bank needs re-authentication. Run `update` with the bank name, complete the browser flow, then re-run `import`.

**SimpleFIN accounts need attention.** This job only calls Actual's bank sync. Relink or repair the connection in the Actual Budget UI, then re-run `simplefin.js`.

**Questrade: `all tokens failed` / `token exchange failed`.** The stored refresh token and the env seed both failed. Put a new refresh token in the env var and delete the matching file under `data/`.

**Edits to `jobs/` on the NAS seem to do nothing.** The container is not mounting `jobs/`. Rebuild or pull the image and recreate the container.

**Plaid or rclone paths look wrong after `sudo docker compose`.** The compose file mounts `${HOME}/.config/...`. Recreate with `sudo HOME=$HOME docker compose up -d --force-recreate`.

**CAD Home Value errors that `last_fetched` is not newer than `last_updated`.** This job does not fetch the estimate. It only applies a newer `value:` already written on the note. If the note was not updated, there is nothing for this job to apply.

## Environment variables

Names only. See `example.env` for comments and defaults. Required vs optional is noted where the code treats them differently.

**Actual**

- `ACTUAL_SERVER_URL` — from Alfred, usually `http://host.docker.internal:5006` so helpers skip Cloudflare
- `ACTUAL_SERVER_PASSWORD`
- `ACTUAL_SYNC_ID` (falls back to `ACTUAL_BUDGET_ID`)
- `ACTUAL_FILE_PASSWORD` (optional, for an encrypted budget file)
- `ACTUAL_SERVER_ENCRYPTION_PASSWORD` (optional; used by the Plaid client)
- `ACTUAL_CACHE_DIR` (optional, default `./cache`)
- `NODE_TLS_REJECT_UNAUTHORIZED`

**Home Assistant**

- `HA_TOKEN` — used by `run.sh` notify and by Finley
- `HA_URL` — used by Finley only (default `http://127.0.0.1:8123` if unset)

**Plaid**

- `PLAID_CLIENT_ID`
- `PLAID_SECRET_SANDBOX`
- `PLAID_SECRET_PRODUCTION`
- `PLAID_SECRET_DEVELOPMENT` (read by `plaid/config.js` if `PLAID_ENV=development`; not listed in `example.env`)
- `PLAID_ENV`
- `PLAID_COUNTRY_CODES`
- `PLAID_PRODUCTS`
- `PLAID_LANGUAGE`
- `APP_PORT`
- `APP_BIND_ADDRESS`
- `APP_URL`

**Questrade**

- `CASS_QUESTRADE`
- `JASON_QUESTRADE`

**Interest**

- `INTEREST_PAYEE_NAME`

**Zestimate**

- `HASDATA_API_KEY`
- `ZESTIMATE_PAYEE_NAME` (unused by the current job)

**ServiceMac**

- `SERVICEMAC_EMAIL`
- `SERVICEMAC_PASSWORD`
- `SERVICEMAC_TENANT_SID`
- `SERVICEMAC_BORROWER_SID` (unused by the current job)
- `SERVICEMAC_LOAN_SID`
- `SERVICEMAC_LOGIN_URL` (optional)

**Guideline**

- `GUIDELINE_EMAIL`
- `GUIDELINE_PASSWORD`
- `GUIDELINE_TOTP_SECRET`
- `GUIDELINE_ACCOUNT_NUMBER`

**Finley**

- `FINLEY_KBB_URL`
- `FINLEY_ODOMETER_ENTITY`
- `FINLEY_PRICE_TYPE`
- `FINLEY_CONDITION`

**Backup**

- `RCLONE_REMOTE`
- `RCLONE_REMOTE_DIR`
- `BACKUP_KEEP_DAYS`

**Placeholders for unused scripts** (in `example.env`, not used by `run.sh`): `KBB_PAYEE_NAME`, `RENTCAST_API_KEY`, `RENTCAST_PAYEE_NAME`, `INVESTMENT_PAYEE_NAME`, `INVESTMENT_CATEGORY_GROUP_NAME`, `INVESTMENT_CATEGORY_NAME`. The Dockerfile also defines unused Bitcoin and SimpleFIN placeholders.

## Layout

```
run.sh              cron entrypoint (HA notify on failure)
jobs/               helper scripts listed above
plaid/              Plaid Link CLI and browser UI
lib/actual.js       shared Actual helpers
data/               Questrade token files (gitignored)
cache/              Actual API cache (mounted)
example.env         env template
docker-compose.yml  Alfred / NAS container
_unused/            scripts not wired into run.sh
```

## License

This repository is a fork of [psybers/actual-helpers](https://github.com/psybers/actual-helpers). Keep the `LICENSE` file.
