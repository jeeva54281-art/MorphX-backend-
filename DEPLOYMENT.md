# Deploy the MorphX beta

Deploy one instance behind an HTTPS proxy. Keep the container network private, preserve the public Host header, and have the proxy replace forwarded-address headers. Set `MORPHX_TRUSTED_PROXY_HOPS` only for the configured proxy chain.

## Staging release

1. Create or select a staging Supabase project separate from production. Set its Auth Site URL, configure redirect URLs and SMTP, and run the checked-in migrations against staging. Use the Supabase CLI migration history and dry-run before applying changes.
2. Build the Docker image from the app root with `docker build -t morphx-beta .`. The GitHub workflow installs the lockfile, runs both SQL migration suites and the C++ build, and builds this image.
3. Attach a persistent volume mounted at `/app/.data` and writable by the container's `node` user. Inject these environment values through the hosting provider's secret and configuration settings:
   - `MORPHX_PUBLIC_ORIGIN` for the exact public HTTPS origin and `MORPHX_STORAGE=supabase`.
   - `MORPHX_INVITED_EMAILS` with the exact verified addresses of your staging testers.
   - `MORPHX_SUPABASE_URL`, `MORPHX_SUPABASE_PUBLISHABLE_KEY`, and `MORPHX_SUPABASE_SECRET_KEY` for staging.
   - `MORPHX_AI_PROVIDER=sarvam` with `SARVAM_API_KEY`, or `MORPHX_AI_PROVIDER=ollama` with the deployed Ollama base URL.
   - Set `MORPHX_ENABLE_FLIGHTS=1` only with `SERPAPI_API_KEY`. Set `MORPHX_ENABLE_SCRAPE=1` to expose authenticated PageSift. Set `MORPHX_HOSTED_VOICE=1` with `MORPHX_SPEECH_PROVIDER=sarvam` and the Sarvam key to expose hosted account voice.
   - Enable `MORPHX_AGENT_JOBS=1` after both migrations are present. If enabling Fleet, configure its existing server-side mappings and the verified owner account.
4. Route the deployment's probes to `/livez` and `/readyz` on port 8080. Readiness checks workspace storage and the jobs schema when enabled. Use `/api/health` for provider diagnostics. Persist production JSON logs and alert on sustained 5xx errors, throttling, worker errors, and request latency.
5. Run `node backend/check-supabase.mjs` with staging configuration. With `MORPHX_AGENT_JOBS=1`, it also checks jobs-table access. This is a read-only service check; it does not verify SMTP delivery, OAuth consent, or all migration RPCs. Verify email and configured OAuth sign-in, workspace creation and restoration after restart, and provider access using staging accounts. Test logout from one device and all devices.

## Signed iPhone acceptance gate

Use one staging backend instance and a separate staging Supabase project. Keep the existing local preview configuration intact; inject staging secrets through the host's private settings. Never reuse a production volume for this drill.

- Install full Xcode and its iOS platform support. Set the app target's signing team and `MORPHX_API_ORIGIN` to the deployed HTTPS origin. Enable `MORPHX_NATIVE_SIGN_IN=1` on that server. Run `npm run ios:sync`, then build and sign the existing `ios/App/App.xcodeproj` for the registered iPhone or TestFlight.
- Sign in with a staging account on the physical iPhone. Send a Sarvam message and run one LangSmith agent using the configured staging owner identity. Close and reopen the app; confirm the same account, workspace and both replies are restored.
- Test email code delivery, resend, expiry, Apple and Google consent, cancellation, and sign-out. A provider being enabled does not prove the sign-in flow works.
- Hold to record, release to an editable transcript, and confirm no automatic message submission. Check microphone permission denial, keyboard dismissal, scrolling and safe areas on the device.
- Interrupt networking during a durable run, then reconnect and reopen. Confirm the result appears once and only one provider run was dispatched. The client saves its original request key before submission and resumes it after a lost response. Verify this on device; automated tests use simulated transport and storage.
- Run the restore drill below against fresh staging storage and verify the same staging account's workspace. The temporary SQLite WAL regression test is useful coverage, but is not evidence of a deployed Supabase restore.

Do not declare the beta accepted until these device checks pass. Reminder delivery, account deletion and retention still need implementation and verification. Gmail, Google Calendar, live web research and scheduled automation remain follow-on work.

## Jobs and rollback

Clients using a durable agent run submit an `Idempotency-Key` to `POST /api/agents/run`. The server returns `202` and a job URL. The same account can read it with GET or request cancellation with DELETE. Jobs that may already have reached a provider become `interrupted` when their lease expires. Review the provider before submitting a new request. Workspace commits remain protected by the existing revision check.

Keep the previous image available. A failed release can roll back with the durable job and hosted voice flags disabled. Retain the additive migration and existing workspace data. Keep one replica until sessions, OAuth flow state, Fleet mappings, and quotas have shared storage.

## Restore drill

Use `node scripts/backup-sqlite.mjs SOURCE.sqlite DESTINATION.sqlite` on the host for each existing SQLite database. It includes committed WAL data and refuses to overwrite an existing backup. Store the snapshots in encrypted backup storage. Restore into a fresh staging volume with the application stopped, apply private ownership and permissions, and start the app against the restored staging volume. Restore Supabase through the project's backup tooling and verify access using a staging account before declaring recovery successful.
