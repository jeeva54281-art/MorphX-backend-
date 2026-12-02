# Connect MorphX to Supabase

The Node backend supports Supabase Auth and Supabase Postgres without changing the app's interface. It remains on SQLite until a real project is configured and `MORPHX_STORAGE=supabase` is selected. Preparing this code does not create or connect a hosted project.

## 1. Create the project

Create a project named **MorphX** in the [Supabase dashboard](https://supabase.com/dashboard). Select your organization and a suitable nearby region. Keep the generated database password in your password manager; MorphX's API does not need that password.

The project URL and publishable key are available from the project's Connect dialog or API settings. The database adapter also needs a **server secret key**, configured privately on the Node server. Do not paste that key in chat, commit it, or put it in `www/`. A legacy `service_role` key is accepted by the adapter, but new projects should use the current secret key type.

## 2. Apply the database migration

Apply `supabase/migrations/202610170001_morphx_backend.sql` to the selected project using the Supabase SQL Editor. Review the project selection before running it. It adds MorphX objects only:

| Object | Purpose |
| --- | --- |
| `auth.users` (managed by Supabase) | Verified email, Google and Apple account identities |
| `public.morphx_workspaces` | One versioned workspace per user, including chats, agents, memory, drafts, calendar, reminders and activity |
| `public.morphx_executions` | Agent execution records linked to their owner |
| `morphx_save_workspace` | Saves workspace and optional execution atomically; rejects stale revisions |
| `morphx_storage_health` | Read-only schema readiness check |

Both app tables have row-level security. Authenticated direct reads are restricted to the owner's rows; anonymous reads and browser writes are denied. The save function is executable only by the privileged server role. The Node API supplies the owner from its verified account session and ignores any owner sent in a request body. The server key bypasses RLS, so the API's owner check is essential and that key must stay private.

This keeps the existing workspace format for compatibility. It is a JSON document per account, rather than separate relational tables for every app feature. Existing size and revision limits remain in place.

## 3. Configure storage

Create `.env` from `.env.example` if it does not exist. Preserve existing Ollama and deployment settings. Set these values locally:

```dotenv
MORPHX_SUPABASE_URL=https://YOUR_PROJECT.supabase.co
MORPHX_SUPABASE_PUBLISHABLE_KEY=YOUR_PUBLISHABLE_KEY
MORPHX_SUPABASE_SECRET_KEY=YOUR_SERVER_SECRET_KEY
```

Then enable cloud storage in the same file.

```dotenv
MORPHX_STORAGE=supabase
```

Follow [AUTH-SETUP.md](AUTH-SETUP.md) for redirect URLs, email templates/SMTP, Google and Apple provider credentials. Restart the preview server to load the configuration. `/api/health` then reports `storage.provider: "supabase"` and `storage.ready: true`. `/api/auth/session` reports `configured: true`. These indicate service readiness; test an actual account before considering the connection complete.

## Verify with real accounts

1. Choose **Sign up** and verify an email code/link, or complete a configured Google/Apple flow. Formatting an email address alone never grants a real account session.
2. Create a chat or edit an agent, reload, then sign in to the same account in another browser. The workspace should restore from Supabase.
3. Sign in with a different account and confirm it has a separate workspace. Sign out and confirm workspace APIs require authentication.
4. Check the two MorphX tables in the dashboard. An agent result should appear with its workspace revision and execution record.

When an account first initializes an empty cloud workspace, MorphX imports that account's existing claimed SQLite workspace, if present; otherwise it uses the browser seed. It never overwrites an already initialized cloud workspace during bootstrap. Existing standalone local execution audit rows remain in SQLite; only workspace state and subsequent executions are stored in Supabase. Local data is not deleted.

After activation, failed cloud requests produce an error; they do not silently save to SQLite. The local `.data/morphx.sqlite` file still holds MorphX browser sessions and PKCE login attempts. Retain it on this server. Multiple Node instances would need a shared session store before deployment. Supabase sessions are exchanged for seven-day MorphX cookies; global Supabase account revocation is not automatically reflected in existing MorphX cookies (see Auth setup).

Supabase storage does not host the Node server or Ollama. The desktop preview still needs its server running, and local AI still runs on the laptop. Production API hosting, HTTPS, native callback handling and external Gmail/calendar integrations are separate work.

Official references: [API keys](https://supabase.com/docs/guides/getting-started/api-keys), [row-level security](https://supabase.com/docs/guides/database/postgres/row-level-security), [Auth redirect URLs](https://supabase.com/docs/guides/auth/redirect-urls).
