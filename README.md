# MorphX AI backend

The browser and iPhone Safari preview use a Node API with SQLite by default, with Ollama for local inference and optional LangSmith Fleet orchestration. Supabase Auth and cloud workspace storage are supported through [SUPABASE-SETUP.md](SUPABASE-SETUP.md). The API runs inside the existing preview server; the phone uses the same port 8001 and QR URL.

## Start

Use Node 22.16 or newer (the development laptop uses Node 24).

1. Start Ollama and install `qwen3:1.7b`: `ollama pull qwen3:1.7b`.
2. Optionally copy `mobile-app/.env.example` to `mobile-app/.env` to choose another installed model or Ollama address. Configuration stays on the server.
3. Start the existing iPhone or phone launcher. For direct development, `npm run dev` from `mobile-app` serves the API and interface together.
4. Reload the app after server changes. Keep the laptop awake for iPhone previews.

## Available behavior

- Real AI responses using the selected agent's personality and conversation context.
- AI-generated email drafts saved in the workspace; they are not delivered.
- Writing, planning and summaries of provided text in agent workspaces.
- Saved agent memory and relative-time reminders. Reminder notifications are not connected.
- Database-backed conversations, configuration, agent history and execution records.
- Paused agents are refused by the server. Failures restore the UI's idle state.

Gmail, Google Calendar, live web search, push notifications and scheduled automation are not connected to this API. Requests for those actions return an explicit unavailable result instead of simulated success. Existing preview data is imported from that browser's local storage when a workspace is first initialized.

## API

| Route | Method | Behavior |
| --- | --- | --- |
| `/api/health` | GET | Backend version, local model and selected storage readiness |
| `/api/bootstrap` | POST | Initialize or restore this browser's workspace |
| `/api/state` | GET | Read saved state and revision |
| `/api/state` | PUT | Save state with an expected revision |
| `/api/agents/run` | POST | Execute `{ "agentId": "atlas", "text": "Help me plan my week" }` |
| `/api/flights/search` | POST | Search Google Flights through SerpApi |
| `/api/preview/agents/run` | POST | Localhost-only sample AI; accepts `{ "agentId", "text", "state", "previewSession" }` with `X-MorphX-Preview: app`; returns updated sample state without account sessions or workspace database access |

The localhost sample endpoint uses the same agent engine. Non-mapped agents use the installed Ollama model; the five configured domain orchestrators use their saved LangSmith Fleet agents. It processes only the validated sample state provided in the request, omits account cookies in the client, and never reads or writes SQLite workspaces or Supabase. One sample inference runs at a time; invalid, cross-site, LAN and public-origin requests are rejected. Protected account APIs still require sign-in.

Agent runs return their actual reply, execution status, tool trace, state and revision. Writes use transactions and revision checks to prevent stale requests from overwriting newer state. The default SQLite database is `mobile-app/.data/morphx.sqlite`, outside public app assets and ignored by Git. With `MORPHX_STORAGE=supabase`, workspace and new execution data use Supabase Postgres instead; local browser sessions and login flow state remain in SQLite. Cloud mode requires configured account authentication and does not fall back to SQLite on an outage.

Without an Auth project, each browser receives a random, HttpOnly, SameSite cookie identifying an isolated local workspace. The login screen now supports Supabase Google/Apple OAuth and passwordless email authentication: follow [AUTH-SETUP.md](AUTH-SETUP.md) to configure it. When configured, workspace APIs require a verified account and workspace data is associated with that account. Same-origin checks reject unrelated websites. A production deployment still needs HTTPS, production traffic limits and a configured native API address; the bundled Capacitor app does not inherit a laptop URL automatically.

## Flight search

The C++ worker validates flight queries, calls SerpApi over HTTPS, and formats
the results. MorphX's Node server handles sign-in and passes the request and
response between the app and the worker as JSON.

From the app directory on macOS or Linux, use a C++20 compiler with libcurl
development headers and run `sh scripts/build-flight-search.sh`. On macOS the
Command Line Tools include both. The build downloads and verifies the pinned
JSON header on first run. It writes the executable to `.data/flight-search/worker`.
For deployment with a separately built binary, set `MORPHX_FLIGHT_SEARCH_BIN` to
its absolute path.

Add `SERPAPI_API_KEY` to the private `.env` beside `.env.example`, then restart
the server. Run `node scripts/serve.mjs`, or open the Mac preview with
`Open MorphX Login.command`. In MorphX, open **Find a flight** and select the
airports and dates. Use the same-origin server or the iPhone Safari preview for
backend access.

Google's [Flights Search partner integration](https://developers.google.com/travel/flights)
is invite-only. The backend uses [SerpApi's Google Flights engine](https://serpapi.com/google-flights-api)
with deep search and the provider's standard caching. Searches use the SerpApi
account's quota. The key is read only by the backend.

Try the route from the screenshot on the local server.

```bash
curl http://127.0.0.1:5173/api/flights/search \
  -H 'Content-Type: application/json' \
  -H 'X-MorphX-Preview: app' \
  -d '{"origin":"DEL","destination":"BLR","departureDate":"2026-12-16","travelers":1,"cabin":"economy"}'
```

The route takes three-letter airport codes and dates in `YYYY-MM-DD` format.
It defaults to one adult, economy, INR, and the India market. Override the
localization with `currency` and `market`. Use `maxStops: 0` for nonstop, `1`
for up to one stop, and `2` for up to two stops. Provide `returnDate` for a
round trip. To retrieve return flights, repeat the round-trip request with a
`departureToken` from the chosen outbound result.

The response contains `bestFlights`, `otherFlights`, `cheapestPrice`,
`priceInsights`, and a Google Flights search link when supplied. Each option
includes local airport times, airlines, segments, layovers, duration, number of
stops, price, and emissions when available. Prices use the requested currency.
The app can rank the returned options by price or duration without a new search.
Fare categories in the form use standard adult fares from the provider.

Hosted searches use signed-in MorphX sessions. The local preview uses the preview header and omits account cookies.

## Validate

Run `npm run check` to verify JavaScript and asset references.

References: [Ollama chat API](https://docs.ollama.com/api/chat), [Qwen3 1.7B](https://ollama.com/library/qwen3:1.7b), [Node SQLite](https://nodejs.org/api/sqlite.html).

## LangSmith orchestrators

The five domain workspaces call the existing private Fleet agents configured by
`MORPHX_LANGSMITH_*_AGENT_ID` in `.env`. `LANGSMITH_API_KEY` stays server-side.
Set `MORPHX_LANGSMITH_ENABLED=1` after configuring all five IDs, then restart the preview.
No LangSmith SDK, tracing upload, agent configuration edits, permission expansion or worker replacement is performed.
The saved native embedded workers remain under their own orchestrators.

Fleet calls create a thread, start a run, poll that specific run, then read the
Fleet thread itself for its values. The general Agent Server `/state` route is not
exposed by this Fleet endpoint. Only final assistant text is returned to the app;
reasoning, tool messages, file contents and provider error bodies are filtered out.
References: [Fleet API usage](https://docs.langchain.com/langsmith/fleet/code),
[thread runs](https://docs.langchain.com/langsmith/managed-deep-agents-api/runs/create-thread-run).

Browser previews generate a random per-tab `previewSession` in session storage,
omit account cookies, and send only the new prompt to that orchestrator's remote thread.
Existing local chats, saved account data and other agents' histories are not uploaded.
Private thread/run IDs are stored in `.data/langsmith-threads.sqlite`, separately from
account workspaces and outside public files. Account scopes and preview scopes never share a thread.
A same-message retry retrieves an existing timed-out run. A POST with an ambiguous
network outcome is not automatically repeated; inspect that thread in LangSmith.

Personal agents are available to localhost callers. For another device or a hosted
app, set `MORPHX_LANGSMITH_OWNER_USER_ID` to the verified Supabase user allowed to run
the owner's agents. Other app accounts cannot use this personal key. This is an
owner-only integration; a multi-user product needs per-owner credentials and deployment storage.

Human approval interruptions stay blocked. The workspace offers **Review in LangSmith**;
review the exact action there, then return to the app. MorphX never submits a resume,
auto-approval or interrupt-resolution command. Existing paused-agent, drafting,
memory and unavailable outbound-email gates still apply.

`GET /api/health` includes safe orchestrator readiness metadata without keys or remote IDs.
Restart the backend after changing a key or mapping.

## Sarvam chat and speech

Set `SARVAM_API_KEY` in the private `.env`, `MORPHX_AI_PROVIDER=sarvam` and
`MORPHX_SPEECH_PROVIDER=sarvam`, then restart the preview. Main chat and non-Fleet
agents use `sarvam-105b-conversations`; the five private LangSmith orchestrators
continue using their configured Fleet runtimes. `MORPHX_SARVAM_CHAT_MODEL` can select
`sarvam-105b` instead. There is no silent fallback to another provider on failure.

Hold-only recordings use `saaras:v4` through the existing `/api/voice/transcribe`
gateway. The server accepts WebM/Opus, MP4/M4A, OGG and WAV recordings and sends a
multipart request to Sarvam. Automatic speech language detection uses `unknown`;
manual language choices are normalized to Sarvam codes. The original language and
script are preserved without translating the transcript. REST recordings stop at
29 seconds to fit the provider's 30-second limit. The transcript remains an editable
draft and is never automatically submitted to an LLM.

Audio stays in memory in MorphX and is sent to Sarvam only after an intentional
recording. It is not written to local files, account workspaces or Supabase. This is
cloud transcription, so microphone permission and an internet connection are needed.
Preview requests omit account cookies. Existing loopback-only voice and account
isolation checks remain enforced. Provider errors are sanitized, cancellation aborts
the upload, and late results cannot replace the draft after cancellation.

The server uses official REST APIs without adding dependencies. The key is never
embedded in public assets, returned by health/status, or included in source exports.
`GET /api/voice/status` advertises the active engine and capture limit. `GET /api/health` reports the chat provider.

References: [Sarvam chat](https://docs.sarvam.ai/api-reference/chat/chat-completions-v1),
[Speech-to-text](https://docs.sarvam.ai/api-reference/speech-to-text/transcribe).

## Web scraping

Send `POST /api/scrape` with `Content-Type: application/json` and a body such as
`{"url":"https://example.com/"}`. Use the current MorphX account session when
account authentication is configured. Local development without account auth
supports loopback requests. The route fetches one public HTML page and returns
its final URL, HTTP status, title, description, canonical URL, language, page
text, headings, links, images, truncation indicators and elapsed milliseconds.

Install Python 3.9+ on the backend host. Set `MORPHX_SCRAPER_PYTHON` to an
interpreter path if needed. The worker uses the Python standard library.
