# Mothership GM // Virtual Warden

[![CI](https://github.com/jmindek/mothership-gm/actions/workflows/ci.yml/badge.svg)](https://github.com/jmindek/mothership-gm/actions/workflows/ci.yml)

An AI-directed Game Master and tactical mission console for the **Mothership Sci-Fi Horror RPG (1st Edition)**.

Mothership GM parses official and third-party Mothership adventure modules (PDFs), briefs an AI Warden with confidential GM reference material, manages live survivor vitals and psychological stress, and drives atmospheric survival-horror expeditions through an industrial retro-terminal interface.

> *"SURVIVE. SOLVE. SAVE. PICK ONE."*

---

## Requirements

### Runtime & System
- **Node.js**: `v20.0.0` or higher (LTS recommended)
- **Package Manager**: `npm` (v9+)
- **Modern Web Browser**: Chrome, Firefox, Edge, or Safari with WebAssembly / Canvas support (for PDF parsing and local worker execution)

### AI / LLM Backend
An OpenAI-compatible LLM endpoint (local or cloud) running an instruction-following model:
- **Local (Recommended)**:
  - [Ollama](https://ollama.ai) (`http://localhost:11434/v1`) with models like `qwen2.5:32b`, `llama3.1:70b`, or `command-r`
  - [LiteLLM Proxy](https://github.com/BerriAI/litellm) (`http://localhost:4000`)
  - [vLLM](https://github.com/vllm-project/vllm) (`http://localhost:8000/v1`)
  - [LM Studio](https://lmstudio.ai) (`http://localhost:1234/v1`)
- **Cloud**:
  - OpenRouter, OpenAI, or any endpoint accepting OpenAI `/chat/completions` schema.
  - API Key can be entered directly in the in-app **Warden Link Config** modal.

### Optional (For Development & Contributing)
- **uv** or **pre-commit**: For local pre-commit git hooks (`uv tool run pre-commit install`)

---

## Quick Start

### 1. Clone & Install Dependencies
```bash
git clone https://github.com/jmindek/mothership-gm.git
cd mothership-gm
npm install
```

### 2. Start the Development Server
```bash
npm run dev
```

Open [http://localhost:5173](http://localhost:5173) in your browser.

### 3. Deploy Your First Expedition
1. Click **`+ START NEW MISSION`**.
2. Supply your Mothership adventure module PDF (e.g. *Another Bug Hunt*).
3. If an anthology module is detected, select your target operational scenario (e.g. *Scenario 1: Distress Signals*).
4. Choose between the **Pre-Gen Squad** or hit **`🎲 QUICK CREW ROLL`** to generate randomized 1e survivors with gear, patches, and trinkets.
5. Click **`INITIALIZE COMMAND CONSOLE // DEPLOY CREW`** to begin.

---

## Core Features

- **PDF Module Ingestion**: Fast, client-side PDF parser with page-by-page progress. Keeps confidential monster stats, GM tips, and maps restricted to the AI Warden while providing spoiler-shield protection to players.
- **Mission RAG & Warden Codex**: Persists an unbounded multi-book library (rulebooks, bestiaries, world notes, and modules from Local disk or Google Drive) in browser IndexedDB (`Float32Array` + BM25 Hybrid RRF), injects only Top-K relevant chunks per Warden turn instead of stuffing full PDFs into prompts, and provides Spoiler-Shielded Codex Search (`PLAYER-SAFE` vs `GM MODE`).
- **Anthology Scenario Detection**: Automatically parses multi-part campaign anthologies into selectable operational missions.
- **Mothership 1e Tactical Mechanics**:
  - 4 Core Classes: Marine, Scientist, Android, Teamster.
  - Live Stress tracking with visual warning thresholds and Panic Checks (1d20).
  - Integrated Tactical Dice Tray: Mothership 1e `d100` roll-under Stat/Skill checks (`00–99`, doubles-only criticals), `1d10` damage/table rolls, and `1d20` Panic Checks.
  - Ship system integrity gauges and damage telemetry.
- **Warden Tactical Terminal**: Encrypted narrative communications log with ambient styling, quick tactical prompt chips, and instant manual quick-saving to local storage.
- **Save Management**: Resume past expeditions with restored crew vitals, adventure progress, and dialogue logs—stored locally or synced to your own Google Drive (`Mothership GM/saves/`).
- **Google Drive OAuth 2.0 (Optional)**: Pick Mothership PDF modules directly from Google Drive via Google Picker and sync campaign saves across devices using least-privilege `drive.file` scope (tokens held in memory only).

---

## Optional: Google Drive OAuth 2.0 Setup

Google Drive access uses **Google Identity Services (GIS)** + **Google Picker** under the non-sensitive `drive.file` scope (the app can only read PDFs you explicitly select and saves it creates).

### 1. Google Cloud Console
1. Create or select a Google Cloud project and enable **Google Drive API** and **Google Picker API**.
2. Configure **OAuth consent screen**:
   - User Type: **External**, Publishing Status: **Testing** (personal allowlist, up to 100 test users).
   - Add scope: `https://www.googleapis.com/auth/drive.file`.
   - Add your Gmail address under **Test users**.
3. Create an **OAuth 2.0 Client ID** (*Web application*):
   - **Authorized JavaScript origins**: `http://localhost:5173` and `https://<your-cloudfront-domain>` (Google rejects IP literals like `127.0.0.1`).
4. Create an **API Key** for Google Picker:
   - **Application restrictions**: Websites (HTTP referrers) matching the same two origins.
   - **API restrictions**: Restrict key strictly to **Google Picker API**.

### 2. Local Development & Production Deploys
- **Local**: Copy `.env.example` to `.env.local` (gitignored) and populate `VITE_GOOGLE_CLIENT_ID` and `VITE_GOOGLE_API_KEY`.
- **AWS Production**: Add `VITE_GOOGLE_CLIENT_ID` and `VITE_GOOGLE_API_KEY` as GitHub Repository Secrets (injected at build time by `.github/workflows/deploy.yml`), and deploy the updated `infra/template.yaml` CloudFront CSP policy.

---

## Mission RAG & Warden Codex (Local oMLX / AWS Proxy)

1. **Local Embeddings via LiteLLM + oMLX (Apple Silicon)**:
   - Start oMLX and your LiteLLM proxy on `http://localhost:4000`.
   - Set `LITELLM_BASE_URL=http://localhost:4000` and `LITELLM_API_KEY=<your-litellm-token>` in `.env.local` (gitignored, server-side Vite dev proxy only — never bundled into browser JS or `dist/`).
   - Open **`[ WARDEN LINK CONFIG ]`** → **Mission RAG**: Base URL defaults to `/api/llm` (authenticated automatically by the Vite proxy locally and by Lambda + SSM in AWS). Click **`FETCH MODELS`**, select your embedding model, and click **`TEST EMBEDDINGS`**.
   - Optional: configure a rerank model ID to enable second-stage `/v1/rerank`.
   - If no embedding server is running, the Codex automatically falls back to pure-TypeScript **BM25 lexical search**.
2. **Hosted AWS CloudFront**:
   - Configure an optional `embedding-model` SSM parameter via `./scripts/manage-llm.sh set` and deploy `infra/template.yaml` to enable `/api/llm/v1/embeddings`.
3. **Indexing Your Library**:
   - Open **`[ WARDEN CODEX / RAG ]`** → **Persisted Library** to add PDFs, Markdown, or TXT files from Local disk or Google Drive.
   - Tag books as `RULES` / `WORLD` (Player-Safe) or `WARDEN` / `MODULE` (Spoiler-Shielded GM-only). Indexes persist in IndexedDB by `sha256` and can be synced across devices via `Mothership GM/indexes/` in Google Drive.

---

## Scripts

| Command | Description |
| :--- | :--- |
| `npm run dev` | Starts Vite local development server on port 5173 |
| `npm run build` | Runs TypeScript typecheck (`tsc`) and bundles production build (`vite build`) |
| `npm test` | Runs the unit test suite with Vitest |
| `npm run preview` | Previews the production build locally |

---

## CI/CD & Code Quality

- **Pre-commit**: Local git hooks validate `tsc`, `vitest`, and production build integrity on every commit.
- **GitHub Actions (`.github/workflows/ci.yml`)**:
  - Gitleaks Secret Scanning (blocking gate).
  - TypeScript strict type checking.
  - Vitest test suite execution.
  - Vite production build artifact creation.

---

## License

MIT License. Mothership RPG is a trademark of Tuesday Knight Games. This project is an independent companion tool designed for use with the Mothership Sci-Fi Horror RPG.
