# Pharmacy System

Next.js 15 (App Router, Server Actions) · TypeScript · Tailwind CSS 4 · Prisma · PostgreSQL.

Features: staff login, stock overview (reorder + expiry alerts), inventory management, point of sale with atomic stock deduction, sales history.

## Deploy on Vercel
1. Push this folder to a GitHub repo and import it in Vercel.
2. Create or connect a PostgreSQL database and make sure its environment variables are available to the Vercel project.
3. Add these environment variables in **Project Settings → Environment Variables** (see `.env.example`):
   - `DATABASE_URL` = the pooled URL (`POSTGRES_PRISMA_URL`)
   - `DIRECT_URL` = the direct, non-pooling PostgreSQL URL (`POSTGRES_URL_NON_POOLING`)
   - `ADMIN_PASSWORD` = a strong staff login password
   - `AUTH_SECRET` = a long, random secret
   - Optional: `NEXT_PUBLIC_CURRENCY`, `NEXT_PUBLIC_PHARMACY_NAME`
4. Before the first deployment, initialize the database schema once by running `npx prisma db push` from a trusted local terminal with `DATABASE_URL` and `DIRECT_URL` set to the production database. Do not run this command against production data unless you have reviewed the schema changes and have a backup.
5. Deploy. The Vercel build generates the Prisma client and builds the Next.js app; it does not connect to or modify the database. Set all required variables for each Vercel environment you deploy to.

## Continuous integration and deployment
- GitHub Actions runs `npm ci` and `npm run build` for pull requests targeting `main` and pushes to `main`. npm dependencies are cached using `package-lock.json`.
- CI uses placeholder environment values and does not connect to a database or access production secrets.
- Connect the GitHub repository to Vercel to get preview deployments for pull requests and production deployments from the configured production branch. Configure branch protection to require the **CI / build** check before merging to `main`.

## Run locally
```
cp .env.example .env   # fill in values
npm install
npx prisma db push
npm run dev
```

## Notes
- Prices are stored as integer cents.
- Single shared staff password. For multiple staff roles and audit trails, add per-user accounts (e.g. Auth.js) before storing patient data.
- This system tracks stock and sales only; it does not handle prescriptions or controlled-substance registers, which have legal requirements in most countries.

## Pharmacy software license billing — test mode only

This candidate adds a separate, one-time monthly license checkout for the pharmacy's **Hauzral software subscription**. It does not collect money for medicines, medical services, patient records, prescriptions, third-party pharmacies, or sales. Existing inventory/checkout logic is untouched. It never unlocks actual production access. The existing app is single-tenant and uses one shared staff login; do not offer a multi-tenant live SaaS product until real isolated tenant accounts, owner roles, and data/access-policy review are complete.

Default: disabled. Never activate this candidate on production or use live Paystack keys. For a private, synthetic-data staging instance:

1. Provision a separate, empty PostgreSQL database with a name ending in `_billing_test`, using a dedicated restricted account. Apply only `prisma/billing-test.sql` to that database after confirming the database name. Do not run against inventory/sales.
2. Set the existing app's **staging-only** staff authentication variables. Add the commented `BILLING_*` variables in `.env.example` to the preview's server environment. Use an independent random billing owner password (32+ chars), one distinct synthetic tenant ID, an example.com/org/net test email, and an illustrative KES minor-unit monthly price. No plan or recurring charge is created. Leave live keys and production credentials unset.
3. Use a `sk_test_` secret from your verified Paystack sandbox and the exact HTTPS preview origin. Never paste a secret in chat or commit it. This version uses Paystack-hosted **test card checkout** only. To simulate a payment, test card details must come from Paystack's test-payment documentation. Do not use a real card or phone.
4. For this preview, configure a dedicated Paystack **test** webhook endpoint at `https://<preview>/api/billing/webhook` for `charge.success`. Do not overwrite a shared endpoint already serving other apps. If the modern timestamped signing secret is available, set `PAYSTACK_TEST_WEBHOOK_SECRET` (the entire `whsec_` value); otherwise legacy `x-paystack-signature` HMAC is accepted. Modern configured mode fails closed on a missing or invalid modern signature. If multiple apps share an account, route through an approved shared webhook router before production.
5. Sign in as synthetic staff, visit Billing (test), and enter the separate owner password. The server reserves one reference per tenant/calendar month and computes the KES amount without accepting client price or email input. Paystack returns to the authenticated callback; the webhook independently verifies against Paystack. The saved test-domain reference, amount, currency, customer email, and unique provider transaction ID must match. Repeats do not create a second paid receipt. A failed/ambiguous checkout is deliberately not automatically retried; review its saved reference before any recovery. The UI displays actual persisted test receipt status, not a success query parameter.
6. Run `node --test tests/session.test.mjs tests/billing.test.mjs` on Node 22.18+ or 24 (tests mock provider and ledger). Perform a real sandbox end-to-end test only after all staging prerequisites and tenant/owner authorization are confirmed; no real keys or external transactions were used during development.

Official docs:
- https://paystack.com/docs/payments/accept-payments/
- https://paystack.com/docs/payments/verify-payments/
- https://paystack.com/docs/payments/webhooks/
- https://paystack.com/docs/payments/test-payments/

## Private multi-tenant synthetic pilot (local, free)

The legacy Next.js app is still single-tenant: `Medicine`, `Sale`, and `SaleItem` queries are not tenant-scoped and its signed staff session does not identify individual users. **Do not expose the legacy app as a multi-tenant SaaS.** This separate private pilot reuses its inventory concepts (SKU, stock, expiry, reorder alerts, integer-cent prices) and its Paystack billing orchestration, with an independently authenticated, isolated synthetic SQLite data store. It does not mount the legacy Next app, connect to Prisma/PostgreSQL, or grant real license access.

Requirements: Node.js 22.18+ or 24, loopback-only local execution. No paid hosting, databases, API keys, phone numbers, emails to customers, live transactions, card information, SMS or Paystack network calls. Do not enter real customer, staff, pharmacy, medical, patient or transaction data. All supported identities are synthetic example-domain email addresses. Individual passwords are provisioned locally and stored as salted scrypt hashes. They are not committed or printed; create different long passwords for each account.

From the draft branch's local checkout:

```sh
# A private durable local directory; keep this outside the repository.
install -d -m 700 "$HOME/.hauzral-pharmacy-stage"
export PHARMACY_STAGE_MODE=synthetic
export PHARMACY_STAGE_DB="$HOME/.hauzral-pharmacy-stage/pharmacy-stage.sqlite"
export PHARMACY_STAGE_PORT=41938
# Illustrative sandbox fee only: 100000 KES cents = KSh 1,000.00.
export PHARMACY_STAGE_PRICE_MINOR=100000
# Use a different synthetic password (16+ characters) for every account.
read -rsp 'Synthetic owner password: ' PHARMACY_STAGE_PASSWORD; echo
export PHARMACY_STAGE_PASSWORD
npm run stage:seed -- demo-eldoret owner owner-eldoret@example.com
unset PHARMACY_STAGE_PASSWORD
read -rsp 'Synthetic staff password: ' PHARMACY_STAGE_PASSWORD; echo
export PHARMACY_STAGE_PASSWORD
npm run stage:seed -- demo-eldoret staff staff-eldoret@example.com
unset PHARMACY_STAGE_PASSWORD
read -rsp 'Synthetic second owner password: ' PHARMACY_STAGE_PASSWORD; echo
export PHARMACY_STAGE_PASSWORD
npm run stage:seed -- demo-nairobi owner owner-nairobi@example.com
unset PHARMACY_STAGE_PASSWORD
npm run stage:pharmacy
```

Open **http://127.0.0.1:41938/login** on that same computer only. Do not tunnel it or bind it publicly. The stage refuses non-loopback hosts and requires explicit synthetic mode. Sessions (hashed tokens, expiry, revocation) and records persist through server restart. Owners have access to their tenant's sample inventory, owner-only add/delete, and software-license receipts. Staff can search/restock only their tenant and cannot access billing. No caller-supplied tenant determines access. Mutating forms require a same-origin CSRF token.

In Software license, re-enter the owner's individual password. The sandbox uses a server-generated local mock credential and in-process Paystack contract simulator, not the Paystack service. Choose a **simulated** one-time M-Pesa or card payment. The amount is fixed in KES minor units on the server, the renewal period uses Africa/Nairobi, and no recurring debit is created. For unreliable connectivity, select “Simulate lost notification; verify later”, restart if desired, then click **Check saved payment**. The same reserved reference is verified on the server; one reference per tenant/month and one unique provider transaction ID prevent duplicate receipts. No real entitlement gets unlocked. If an initialization is ambiguous, it remains reserved for manual review rather than creating a second payment.

Run `npm run test:pharmacy`. The integration test launches the real private HTTP server twice using a temporary SQLite DB; it provisions two owners across two tenants and one staff account, verifies session persistence, forms, access denial, tenant-scoped inventory writes, manual M-Pesa simulation, loss/restart recovery, forged and replayed webhook handling, exactly one final receipt, and session revocation. The separate legacy candidate still needs a real isolated PostgreSQL staging integration test and verified Paystack test dashboard credentials before real sandbox API calls.

### Production migration checklist (not implemented or authorized)
1. Introduce persisted tenant, unique user identity, owner/staff roles, account recovery and rate-limited session management, plus explicit tenant selection for users belonging to more than one organisation. Map each existing database to an approved tenant in an offline reviewed migration.
2. Add tenant IDs to **all** Medicine/Sale/SaleItem rows, tenant-scoped unique keys (SKU), composite foreign keys and a tenant-bound sale/item transaction. Rework every overview aggregate, inventory search/upload, mutation, POS checkout, sales history, export and background job to take authenticated tenant and enforce ownership. No global unfiltered reads or shared-password fallback. Verify row-level security or equivalent repository enforcement under concurrency.
3. Add a separate durable software-license ledger and access entitlement model for real users; do not collect pharmacy retail proceeds into Hauzral's subscription account. Keep patient/clinical data outside this demo and obtain a separate security/privacy review before any real records.
4. Review actual Paystack sandbox account, approved KES plans/channel support and a dedicated or shared isolated test webhook router. Verify initialization with provider references, payment success only after signed event plus server verification, explicit cancel/reconciliation process, and timeout/replay/duplicate/audit behavior. M-Pesa manual renewal is not auto-renewal.
5. Complete tenant-isolation, auth, database migration/rollback, concurrency, recovery, security and usability testing; separately approve actual prices, live keys, financial account routing, customer communications and production rollout. No production modifications were made for this pilot.
