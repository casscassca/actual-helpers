// Pull unpaid principal from Valon/ServiceMac GraphQL.
// Valon signs borrowers in through Auth0 (id.valon.com) and refuses direct
// password grants, so each run logs in through the web portal with headless
// Chromium (Playwright) and reuses the access token the portal receives.
const api = require('@actual-app/api');
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');
const {
  closeBudget,
  getAccountNote,
  openBudget,
  setSyncStatusPrefix,
  stampAccountLastUpdated,
} = require('../lib/actual');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

const GRAPHQL = 'https://api.valon.com/v1/graphql';
const LOGIN_URL =
  process.env.SERVICEMAC_LOGIN_URL || 'https://lakeview.servicemacusa.com/homeowner/servicemac/login';
const FAIL_SCREENSHOT = path.join(__dirname, '..', 'cache', 'servicemac-fail.png');
const LOGIN_TIMEOUT_MS = 90 * 1000;
const LOAN_QUERY = `
query GetBorrowerDashboardLoanInfo($sid: ID!) {
  loan(sid: $sid) {
    sid
    annualInterestRatePercent
    accountingStateSummary {
      unpaidPrincipalBalance
      interestBearingUnpaidPrincipalBalance
    }
  }
}
`;

function requireEnv(name) {
  const value = process.env[name];
  if (!value) {
    throw new Error(`Missing ${name}`);
  }
  return value;
}

async function saveFailScreenshot(page) {
  try {
    fs.mkdirSync(path.dirname(FAIL_SCREENSHOT), { recursive: true });
    await page.screenshot({ path: FAIL_SCREENSHOT, fullPage: true });
    console.error('Saved screenshot to', FAIL_SCREENSHOT);
  } catch {
    // keep the original error
  }
}

// Log in through the borrower portal and capture the Auth0 access token.
async function valonAccessToken() {
  const email = requireEnv('SERVICEMAC_EMAIL');
  const password = requireEnv('SERVICEMAC_PASSWORD');

  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext();
  const page = await context.newPage();
  let token;

  // Primary: the SPA's code exchange at id.valon.com/oauth/token.
  context.on('response', async (res) => {
    if (token || !res.url().startsWith('https://id.valon.com/oauth/token') || !res.ok()) return;
    try {
      const body = await res.json();
      if (body?.access_token) token = body.access_token;
    } catch {
      // body unavailable (e.g. redirect or worker); fall back to request headers
    }
  });
  // Fallback: the bearer token the dashboard sends to api.valon.com.
  context.on('request', (req) => {
    if (token || !req.url().startsWith('https://api.valon.com/')) return;
    const auth = req.headers().authorization || '';
    if (/^Bearer\s+\S+/.test(auth)) token = auth.replace(/^Bearer\s+/, '');
  });

  try {
    await page.goto(LOGIN_URL, { waitUntil: 'domcontentloaded', timeout: 60 * 1000 });
    const emailField = page.getByLabel('Email');
    await emailField.waitFor({ timeout: 30 * 1000 });
    await emailField.fill(email);
    await page.getByRole('button', { name: 'Continue' }).click();

    // Auth0 Universal Login: username is prefilled from login_hint.
    await page.waitForURL(/id\.valon\.com\/u\/login/, { timeout: 30 * 1000 });
    const username = page.locator('input[name=username]');
    if ((await username.count()) && !(await username.inputValue())) {
      await username.fill(email);
    }
    await page.locator('input[name=password]').fill(password);
    await page.locator('button[type=submit][name=action]').click();

    const deadline = Date.now() + LOGIN_TIMEOUT_MS;
    while (!token) {
      const url = page.url();
      if (/id\.valon\.com\/u\/(mfa|login-email-verification|email-verification|login-passwordless)/.test(url)) {
        throw new Error(`Valon login needs MFA / verification (${url.split('?')[0]}); turn it off or log in by hand`);
      }
      const err = page.locator('.ulp-input-error-message, #prompt-alert, [id^=error-element]');
      if (/id\.valon\.com/.test(url) && (await err.count())) {
        const text = (await err.first().innerText().catch(() => '')).trim();
        if (text) throw new Error(`Valon login failed: ${text}`);
      }
      if (Date.now() > deadline) {
        throw new Error(`Timed out waiting for the Valon access token (last page: ${url.split('?')[0]})`);
      }
      await page.waitForTimeout(500);
    }
    return token;
  } catch (err) {
    await saveFailScreenshot(page);
    throw err;
  } finally {
    await browser.close();
  }
}

async function unpaidPrincipal(accessToken) {
  const res = await fetch(GRAPHQL, {
    method: 'POST',
    headers: {
      accept: '*/*',
      authorization: `Bearer ${accessToken}`,
      'content-type': 'application/json',
      origin: 'https://lakeview.servicemacusa.com',
      referer: 'https://lakeview.servicemacusa.com/',
      'x-client-source': 'web',
      'x-tenant-sid': requireEnv('SERVICEMAC_TENANT_SID'),
    },
    body: JSON.stringify({
      operationName: 'GetBorrowerDashboardLoanInfo',
      variables: {
        sid: requireEnv('SERVICEMAC_LOAN_SID'),
      },
      query: LOAN_QUERY,
    }),
  });
  const data = await res.json();
  if (data.errors?.length) {
    throw new Error(`Valon GraphQL: ${data.errors.map((e) => e.message).join('; ')}`);
  }
  const summary = data.data?.loan?.accountingStateSummary;
  const raw = summary?.unpaidPrincipalBalance ?? summary?.interestBearingUnpaidPrincipalBalance;
  const dollars = parseFloat(raw);
  if (!Number.isFinite(dollars)) {
    throw new Error(`No unpaid principal in response: ${JSON.stringify(data)}`);
  }
  return dollars;
}

async function servicemacAccounts() {
  const result = [];
  for (const account of await api.getAccounts()) {
    if (account.closed) continue;
    const note = await getAccountNote(account);
    if (note && note.includes('servicemac:')) result.push(account);
  }
  return result;
}

// Mark linked accounts Ｘ after a failure (only ones already using ✓/Ｘ).
async function markFailed() {
  try {
    await openBudget();
    try {
      for (const account of await servicemacAccounts()) {
        await setSyncStatusPrefix(account, false);
      }
    } finally {
      await closeBudget();
    }
  } catch {
    // keep the original error
  }
}

async function main() {
  let dollars;
  try {
    dollars = await unpaidPrincipal(await valonAccessToken());
  } catch (err) {
    console.error(err.message || err);
    await markFailed();
    process.exit(1);
  }
  const cents = -Math.round(dollars * 100);
  console.log('ServiceMac unpaid principal:', dollars);

  await openBudget();
  try {
    const accounts = await servicemacAccounts();
    if (!accounts.length) {
      throw new Error('No account note contains servicemac:');
    }
    for (const account of accounts) {
      console.log('Updating', account.name);
      await api.updateAccount(account.id, { balance_current: cents });
      await stampAccountLastUpdated(account);
      await setSyncStatusPrefix(account, true);
    }
  } finally {
    await closeBudget();
  }
}

main().catch((err) => {
  console.error(err.message || err);
  process.exit(1);
});
