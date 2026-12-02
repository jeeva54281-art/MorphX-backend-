# MorphX sign-in setup

The login page uses the supplied cosmic artwork and orb without generating a replacement. Google and Apple use Supabase Auth. MorphX generates, sends, and verifies its own email codes. No Supabase access token, refresh token or provider secret is sent to the app's JavaScript or stored in local storage.

## Connect your Supabase project

1. Create or select a Supabase project. In its settings, find the project URL and **publishable key** (a legacy anonymous key also works). Do not use a secret or service-role key as the Auth key. For both sign-in and cloud app data, follow [SUPABASE-SETUP.md](SUPABASE-SETUP.md), which includes the server-only database key and migration.
2. Copy `mobile-app/.env.example` to `mobile-app/.env`. Set:

   ```dotenv
   MORPHX_SUPABASE_URL=https://your-project.supabase.co
   MORPHX_SUPABASE_PUBLISHABLE_KEY=sb_publishable_...
   ```

   This file is ignored by Git and never served as a public asset. Restart the preview server after changing it.
3. Under Supabase Authentication → URL Configuration, set the Site URL to `http://127.0.0.1:8000` for local development, and add these exact redirect URLs:
   - `http://127.0.0.1:8000/api/auth/callback`
   - `http://127.0.0.1:8000/api/auth/confirm`
   - The corresponding URLs for the host and port you actually use, such as `http://127.0.0.1:5173/api/auth/callback` and `http://127.0.0.1:5173/api/auth/confirm` when running `npm run dev` or the macOS launcher.
4. For deployment, set `MORPHX_PUBLIC_ORIGIN=https://your-app-domain.example` and add its callback URLs to Supabase. Put the Node app behind HTTPS. This setting controls secure cookies and callback destinations; never set it to an unrelated domain.

## Invite-only access

Set `MORPHX_INVITED_EMAILS` in the Node server's private environment to a comma-separated list of exact email addresses. Production requires this setting. Add approved people before they sign in. The server checks the verified address before issuing a MorphX session for email, Google, or Apple. Removing an address and restarting blocks its existing sessions on their next protected request. Apple users who choose Hide My Email must be invited under the exact Apple relay address, or use Share My Email to match their original invitation.

Keep anonymous sign-ins disabled in Supabase. MorphX limits requests by IP and allows one email per address per minute across browsers on the same backend. Behind a reverse proxy, configure `MORPHX_TRUSTED_PROXY_HOPS` to match proxies you control.

To prevent uninvited account rows from being created in Supabase itself via its public Auth endpoints, configure the [Before User Created hook](https://supabase.com/docs/guides/auth/auth-hooks/before-user-created-hook) with the same exact-address policy. The MorphX access check also covers accounts that already exist in Supabase.

## Google

Enable Google in Supabase Authentication → Sign In / Providers. Create a **web** OAuth client in Google Cloud, configure its consent screen and add the **Supabase** provider callback shown in the dashboard as an authorized redirect URI. Enter that web client ID and secret in Supabase. Only basic identity scopes are requested.

## Apple

Enable Apple in Supabase Authentication → Sign In / Providers. Follow Supabase's Apple setup for the Apple Developer Team ID, Services ID, signing key and provider secret. Register the Supabase callback and domain with Apple. Maintain the Apple provider secret's expiry/rotation as described in the official guide. No Apple credentials belong in the browser or source code.

## Email codes

MorphX generates a six-digit code and sends it using [Resend’s email API](https://resend.com/docs/api-reference/emails/send-email). The code expires in 10 minutes, supports five guesses, and can be redeemed once in the browser or app that requested it. MorphX stores only a keyed digest.

For this preview, keep workspace storage on SQLite. The existing Supabase storage schema requires a Supabase Auth user ID, so MorphX email sign-in is unavailable when cloud workspace storage is selected.

1. Verify a MorphX sending domain in Resend and create an API key with sending access.
2. Add `MORPHX_RESEND_API_KEY`, `MORPHX_EMAIL_FROM` (an address on that domain), and `MORPHX_EMAIL_CODE_SECRET` to the server’s private environment. Generate the secret with `openssl rand -hex 32`.
3. Restart the server. Confirm an invited user receives the email and enters it successfully, then confirm the code cannot be reused.

## Sessions and workspace data

- Social sign-in identities are checked through Supabase `getUser`. MorphX email accounts have separate workspace identities.
- MorphX issues its own random HttpOnly, SameSite=Lax cookie, hashes its value in SQLite, and expires it after seven days. HTTPS deployments also use Secure cookies.
- OAuth verifiers are stored only for the short-lived login attempt. Provider access and refresh tokens are discarded after identity verification.
- Existing anonymous workspace data is preserved and can be claimed by the first verified account. A second account cannot claim a workspace that already belongs to another account. Each account returns to its own workspace across browser sessions.
- Local caches are partitioned by verified user ID. **Profile → Sign out** revokes that browser's MorphX session. Other devices keep their own sessions. Supabase global sign-out/account revocation is not automatically propagated to already issued MorphX sessions; their maximum lifetime is seven days.
- When Supabase is configured, all workspace/agent API routes require sign-in. Authentication status and the local model health check remain public. Cross-site API writes are refused; callbacks additionally require the initiating browser's flow cookie and PKCE verifier.

Without a configured project, the real login screen reports that sign-in is unavailable. Use the explicit design preview to explore the sample app.

For design work, `/iphone-preview.html` opens the app directly with sample data by default, even while Supabase is configured. The explicit `/iphone-preview.html?preview=app` link also works. It uses a separate `:preview` browser cache, makes no account API requests, and does not issue an authenticated session. Navigation, the orb, calendar and local interface changes remain available. `/iphone-preview.html?preview=login` previews the login design: its Continue and provider buttons open the sample app without sending emails, starting OAuth or creating an account. The email field still uses browser format validation. A short notice identifies the design preview.

In the browser, live AI and cloud saving require real sign-in through `/iphone-preview.html?preview=account` or `/index.html`. Successful authentication callbacks retain the account view, and callback errors remain visible there. A preview query parameter never authorizes a backend request. Email code delivery requires the MorphX sender configuration above.

## Installed iPhone app

1. Deploy to an HTTPS origin with the auth providers and email code templates configured. Set `MORPHX_NATIVE_SIGN_IN=1` and `MORPHX_PUBLIC_ORIGIN` at the server. The Supabase redirect allowlist still uses the HTTPS `/api/auth/callback`.
2. In Xcode, set the app target build setting `MORPHX_API_ORIGIN` to the same HTTPS origin, without a path or trailing slash. Run `npm run ios:sync` before building, then sign the app with the MorphX team.
3. Apple and Google open in the iOS system authentication session. The app accepts the fixed `com.morphx.app://auth/callback` handoff and exchanges its short-lived code using a verifier generated on the device. The resulting cookie stays in native networking.
4. On a physical iPhone, verify Apple, Google, email codes, cancellation, expired codes, launch after sign-in, and sign-out. With hosted voice enabled, verify the microphone permission and release-to-draft flow.

Google sign-in gives access to MorphX. Gmail and Google Calendar require their own consent when those product features are connected.

## Verification

Run `npm run check` for JavaScript and asset validation, and `npm run ios:sync` to copy the interface into the existing iOS project.

Official references: [Google setup](https://supabase.com/docs/guides/auth/social-login/auth-google), [Apple setup](https://supabase.com/docs/guides/auth/social-login/auth-apple), [email links and OTP](https://supabase.com/docs/guides/auth/auth-email-passwordless), [PKCE](https://supabase.com/docs/guides/auth/sessions/pkce-flow), [custom SMTP](https://supabase.com/docs/guides/auth/auth-smtp).
