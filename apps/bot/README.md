# Vadarod chat harness

Node 22 with pg for optional Postgres storage. Run `npm test` for the HTTP fixture. Run `npm start` for the local page on http://127.0.0.1:3000. The static frontend lives in public/ and Vercel serves the Node function api/chat.js. Use the plain Other framework preset, public as static output, and Node 22. No build command is required.

Use Node 22.13+ with built-in SQLite. Keep the supplied sibling fresh-synthetic-bank directory for the integration test. Run the bank with its own BANK_DB and PORT. For local chat configure APP_ORIGIN (exact browser origin), BANK_URL (fixed bank origin), BANK_SERVICE_KEY and BANK_APPROVAL_KEY (distinct, shared with the bank), SESSION_SECRET (separate random secret of at least 32 characters), and SESSION_DB (private persistent harness SQLite path). The bank receives its service bearer only on session creation. Scoped read and proposal credentials are retained in private server storage. The signed HttpOnly browser cookie contains only an opaque session identifier.

As an alternative to Postgres, hosted serverless can use an already authorized private Redis REST-compatible store via SESSION_REDIS_URL and SESSION_REDIS_TOKEN. Hosted shared storage and the live bank endpoint require separate integration verification. Set OPENROUTER_API_KEY only server-side. OpenRouter enforces its key expiry and account limits.

The transfer card shows the bank draft and its payee, amount in BYN, source account and zero fee under the current bank contract. Only the dedicated human endpoint signs a bank approval. Transfer confirmation and demo incoming events reuse the signed card's idempotency key on retry. Rejection cancels the draft. All requests require the configured Origin and JSON media type, and each action card expires after five minutes.

DeepSeek uses native function calls with a fixed model, standard-tier provider failover for the same model, maximum 3 rounds, the provider’s default output limit, a shared 18-second deadline, and price ceilings of $0.15/$0.40 per million input/output tokens. https://openrouter.ai/deepseek/deepseek-v4-flash-0731

Jev receives only allowlisted keyword fragments and returns an optional topic from answers.intent.choice on /api/alpha/decisions. Its decision has no authority over tools or actions. The main generator still runs when classification is unavailable. https://openrouter.ai/blog/insights/what-is-jev/

The end-to-end test starts the actual SQLite bank and HTTP chat handler with mocked provider responses. It verifies no debit on proposal, session isolation, cross-origin rejection, one debit under confirmation replay, cancellation, and one synthetic credit under incoming replay. No provider credentials, external requests or deployment are needed for the test.

Before opening storage for chat, the harness validates the request and checks for a configured provider key. Human review and incoming-event controls operate independently of model availability. Bank and provider JSON responses are capped at 64,000 streamed bytes and private Redis responses at 8,192 bytes. Local and hosted HTML use the same restrictive CSP header.

For a single hosted Postgres instance, run session-migration.sql as the database owner in the bank database. Create a separate restricted login with its own server-only password and grant only vadarod_chat_runtime to that login. Supply its credential in SESSION_DATABASE_URL with ?sslmode=verify-full. Set the role's connection limit to fit the owner's approved database plan. Keep bank and chat logins separate. With this option Redis is unnecessary. SQLite and Redis remain available when SESSION_DATABASE_URL is unset.

Postgres serializes short admission transactions across workers. It reserves before the call to open a bank session, allowing at most 128 live records, 12 starts per rolling minute and four pending starts. Failed reservations expire in one minute and completed sessions expire after 24 hours. Reads enforce expiry immediately and the next admission removes expired rows. SQL execution, lock waits, idle transactions and pool acquisition have independent deadlines. The app never holds an open SQL transaction during bank HTTP.

Run the PostgreSQL fixture with BANK_FIXTURE_DIR set to the absolute fresh-bank-postgres source directory and run node --test e2e.test.js pg-fixture.test.mjs under Node 22.

### Conversation memory

Set the server-only pair `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN`, or the Vercel KV REST pair `KV_REST_API_URL` and `KV_REST_API_TOKEN`. Keep the existing PostgreSQL session configuration. Use the HTTPS REST URL and a token permitted to GET and EVAL a conditional SET with expiry. Preview and Production use separate key prefixes. Scope access to the bot project.

A signed session owns one revisioned Redis value with a 120-second TTL. The bot retains selected terms and bounded directory references. Bank credentials, approval tickets, text transcripts, and ledger records stay outside this value. Concurrent changes return HTTP 409. A Redis failure returns HTTP 503 when memory is needed. Confirmation and receipt requests continue through the existing bank interfaces.

### Saved conversation context

A saved chat retains up to 100 user/assistant pairs. New ordinary messages retain the full accepted user text (1,200 UTF-16 code units) and assistant reply (2,400). Existing redactions still apply. Previously truncated text cannot be recovered. All ordinary Russian conversations within those limits fit the 950,000-byte model transcript allowance. If unusually byte-heavy text exceeds it, the model still gets every user turn; assistant replies with fewer query-word matches, oldest first on ties, can be replaced by a visible omission marker in the model input. The saved transcript remains available in the UI. Context is scoped to the selected chat, and newer explicit corrections take precedence for the same task.

A verified partial transfer also saves its selected fields separately from transcript text. It is bound to the chat and bank session and rechecked against the live directory and open accounts. After the two-minute active context expires, a completed set of saved terms can be reviewed and resumed with «продолжи перевод». Starting a new transfer, cancelling or producing a draft retires the saved partial instruction. Payment authorization remains on the human confirmation card.
