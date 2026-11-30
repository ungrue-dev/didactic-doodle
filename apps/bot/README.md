# Vadarod chat harness

Node 22 with pg for optional Postgres storage. Run `npm test` for the HTTP fixture. Run `npm start` for the local page on http://127.0.0.1:3000. The static frontend lives in public/ and Vercel serves the Node function api/chat.js. Use the plain Other framework preset, public as static output, and Node 22. No build command is required.

Use Node 22.13+ with built-in SQLite. Keep the supplied sibling fresh-synthetic-bank directory for the integration test. Run the bank with its own BANK_DB and PORT. For local chat configure APP_ORIGIN (exact browser origin), BANK_URL (fixed bank origin), BANK_SERVICE_KEY and BANK_APPROVAL_KEY (distinct, shared with the bank), SESSION_SECRET (separate random secret of at least 32 characters), and SESSION_DB (private persistent harness SQLite path). The bank receives its service bearer only on session creation. Scoped read and proposal credentials are retained in private server storage. The signed HttpOnly browser cookie contains only an opaque session identifier.

As an alternative to Postgres, hosted serverless can use an already authorized private Redis REST-compatible store via SESSION_REDIS_URL and SESSION_REDIS_TOKEN. Hosted shared storage and the live bank endpoint require separate integration verification. Set OPENROUTER_API_KEY only server-side. OpenRouter enforces its key expiry and account limits.

The transfer card shows the bank draft and its payee, amount in BYN, source account and zero fee under the current bank contract. Only the dedicated human endpoint signs a bank approval. Transfer confirmation and demo incoming events reuse the signed card's idempotency key on retry. Rejection cancels the draft. All requests require the configured Origin and JSON media type, and each action card expires after five minutes.

DeepSeek uses native function calls with a fixed model, one endpoint per request, maximum 3 rounds, the provider’s default output limit, a shared 18-second deadline, and price ceilings of $0.05/$0.15 per million input/output tokens. The Nov 29 model listing quoted $0.04532/$0.136. https://openrouter.ai/deepseek/deepseek-v4-flash-0731

Jev receives only allowlisted keyword fragments and returns an optional topic from answers.intent.choice on /api/alpha/decisions. Its decision has no authority over tools or actions. The main generator still runs when classification is unavailable. https://openrouter.ai/blog/insights/what-is-jev/

The end-to-end test starts the actual SQLite bank and HTTP chat handler with mocked provider responses. It verifies no debit on proposal, session isolation, cross-origin rejection, one debit under confirmation replay, cancellation, and one synthetic credit under incoming replay. No provider credentials, external requests or deployment are needed for the test.

Before opening storage for chat, the harness validates the request and checks for a configured provider key. Human review and incoming-event controls operate independently of model availability. Bank and provider JSON responses are capped at 64,000 streamed bytes and private Redis responses at 8,192 bytes. Local and hosted HTML use the same restrictive CSP header.

For a single hosted Postgres instance, run session-migration.sql as the database owner in the bank database. Create a separate restricted login with its own server-only password and grant only vadarod_chat_runtime to that login. Supply its credential in SESSION_DATABASE_URL with ?sslmode=verify-full. Set the role's connection limit to fit the owner's approved database plan. Keep bank and chat logins separate. With this option Redis is unnecessary. SQLite and Redis remain available when SESSION_DATABASE_URL is unset.

Postgres serializes short admission transactions across workers. It reserves before the call to open a bank session, allowing at most 128 live records, 12 starts per rolling minute and four pending starts. Failed reservations expire in one minute and completed sessions expire after 24 hours. Reads enforce expiry immediately and the next admission removes expired rows. SQL execution, lock waits, idle transactions and pool acquisition have independent deadlines. The app never holds an open SQL transaction during bank HTTP.

Run the PostgreSQL fixture with BANK_FIXTURE_DIR set to the absolute fresh-bank-postgres source directory and run node --test e2e.test.js pg-fixture.test.mjs under Node 22.
