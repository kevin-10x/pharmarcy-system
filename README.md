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
