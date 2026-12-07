# Portfolio Assistant

Internal tool for Platinum Education consultants. It checks a student's work against each creative partner's portfolio requirements (VCAD, LCCA, SAE), then writes and lays out an editable 16:9 portfolio deck that downloads as PowerPoint.

## How it runs

- `public/index.html` is the app. It is the same page as the Claude artifact version.
- `public/claude-shim.js` stands in for Claude's artifact runtime, so the page runs on its own website.
- `server.js` serves the page and forwards AI requests to the Anthropic API. The API key stays on the server.
- Nothing consultants send (student details, images) is stored or logged on the server.

## Railway settings (Variables tab)

| Variable | Required | What it does |
| --- | --- | --- |
| `ANTHROPIC_API_KEY` | Yes | Company Anthropic API key. Without it, AI writing is off. |
| `APP_PASSWORD` | Recommended | Turns on a shared team password (the browser asks for it; any username works). |
| `ANTHROPIC_MODEL` | No | Model for reviews and decks. Default `claude-sonnet-5-5`. |
| `RATE_LIMIT_PER_IP` | No | AI requests per hour from one address. Default 40. |
| `RATE_LIMIT_GLOBAL` | No | AI requests per hour for the whole site. Default 400. This caps API spending. |

Railway sets `PORT` itself. Start command: `npm start`. Health check path: `/healthz`.

## Run locally

```
ANTHROPIC_API_KEY=... node server.js
```

Then open http://localhost:3000.
