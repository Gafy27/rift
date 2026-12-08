# P6.1: Google sign-in alongside email

Status: draft (2026-11-22).
Depends on the browser sign-in in `apps/api/lib/login.ts` (loopback handoff, browser sessions, refresh tokens). Adds Google as the primary button. The emailed 6-digit code stays for people without a Google account.

## Do

### D1: Both paths

`GET /v1/auth/browser/login` keeps `state`, `callback`, and optional `fresh`, and the remembered-browser confirm page. The email form collects the address and mails a 6-digit code, valid about 10 minutes. The code is single-use and rate-limited, stored hashed (`browser_logins.link_hash`; rename the column with the concept).

The page offers "Continue with Google" (primary) and the code path. The user types the code on the verify page. A correct code starts the 30-day browser session, issues the one-time handoff, and redirects to the CLI loopback.

Google starts an OAuth authorization-code flow:

- Redirect to Google with `response_type=code`, `scope=openid email`, `redirect_uri={RIFT_PUBLIC_URL}/v1/auth/browser/google/callback`.
- Store the CLI `state`, `callback`, a nonce, and a 10-minute expiry in `browser_logins`. The callback accepts only that row.

Add `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`. The Google client's redirect URI is `{RIFT_PUBLIC_URL}/v1/auth/browser/google/callback`. The mailer, `nodemailer`, `SMTP_*`, and `MAIL_FROM` stay.

Existing browser sessions and refresh tokens stay valid.

### D2: Callback

`GET /v1/auth/browser/google/callback`:

1. Exchange the code at Google's token endpoint, server-side.
2. Verify the ID token: Google's signature, `iss` is `accounts.google.com` or `https://accounts.google.com`, `aud` is `GOOGLE_CLIENT_ID`, `exp` is in the future, `email_verified` is true. The identity is the verified email, lowercased.
3. `mayStartSignIn(email)` is unchanged. No grant and no membership: the failure page, and no row created.
4. On success, do what a correct code does: start the 30-day browser session, issue the one-time handoff, redirect to the CLI loopback. `exchangeHandoff` stays.

### D3: Who gets in

Unchanged: a grant in `account_access`, or a membership. No Google Workspace domain restriction.

The first admin is still `AUTH_ADMIN_EMAIL`, inserted by migrate. That address is a Google account and signs in with Google.

Ship with two admins. Losing a Google account is not a lockout while another admin exists: that admin grants the replacement with `rift access grant`, and the last-admin rule already keeps one admin. An operator with database access can insert an `account_access` row by hand.

## Done when

- Both paths work. A Google account and a non-Google address can each sign in.
- Fresh `rift login` via Google: Continue with Google, then the CLI has tokens.
- A second `rift login` inside the browser session is the confirm page, one click.
- An address with no grant and no membership fails at the callback. No principal, session, or handoff row.
- A bad or expired OAuth state fails at the callback.
- A non-Google address signs in with a 6-digit code; expired or wrong codes fail.
- Two admins are listed (`rift access list`).
