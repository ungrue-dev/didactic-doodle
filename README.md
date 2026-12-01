# Vadarod local candidate

With Node 22 and Google Chrome installed, run `npm run verify`. Set CHROME_BIN to a Chromium executable when required. Set SCREENSHOT_DIR to save both desktop and mobile screenshots. The local verification uses synthetic data and a deterministic provider fixture. Bank and harness communicate over real loopback HTTP. Neither credentials nor hosted services are needed.

The tests check seeded history, exact balances, human confirmation and rejection, retry receipts, incoming credits, and the receipt drawer with default and reduced motion. Use npm start for a loopback UI without model access. Local ledger and sessions expire when the runner stops.

The bank project root is apps/fresh-synthetic-bank. For PostgreSQL integration instructions see its README and migration.sql. The hosted bank requires a shared transactional PostgreSQL service. The hosted harness requires protected human access and an authorized shared session store. See apps/bot/README.md. Keep automatic Git deployment disabled until storage, account allowance, private Git access, security review, and authenticated live smoke tests are verified.

## Hosted setup after access and allowance are established

1. Use the private ungrue-dev/vadarod-hackathon repository and the two project roots above.
2. Confirm existing no-extra-cost PostgreSQL capacity for both services, using separate least-privileged logins. Apply the supplied migration with a migration identity and grant the runtime identity the documented table permissions. Keep migrations separate from runtime startup.
3. Configure the bank's BANK_DATABASE_URL, BANK_SERVICE_KEY and BANK_APPROVAL_KEY as managed server secrets. Configure the bot's BANK_URL with the exact HTTPS bank origin and APP_ORIGIN with the exact protected bot origin. Supply matching bank keys, separate SESSION_SECRET, and SESSION_DATABASE_URL for the restricted chat login after applying apps/bot/session-migration.sql. Provision OPENROUTER_API_KEY and ALLOWED_KEY_CAP_USD only under an established provider allowance. Use Vercel Authentication for the bot and verify its protection scope covers the deployed URL. Protect every sensitive banking route using its application credential.
4. Check the exact Git revision, deploy each guarded project deliberately, and verify unauthenticated access denial and the synthetic approval flows on the hosted URLs before enabling access. Local verification does not exercise provider billing or production identity and routing.
