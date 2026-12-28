# CI/CD Architecture & Operations Guide

This document describes the automated CI/CD pipeline, containerization setup, AI validation strategy, and deployment workflow for **NovaMind**.

---

## 1. Pipeline Architecture

```mermaid
flowchart LR
  A["Push / PR (main, development, v*.*.*)"] --> B["CI: code-quality"]
  A --> C["CI: test (unit + mocked LLM + MongoDB)"]
  A --> D["CI: build-and-validate (Vite, Compose, Hadolint, Docker Build, Trivy)"]
  A --> E["CI: security-scan (npm audit, Gitleaks)"]
  B --> F{"All CI checks pass on push?"}
  C --> F
  D --> F
  E --> F
  F -- "Yes (main / development / v*)" --> G["CD: resolve target"]
  G --> H["CD: build & push images to GHCR"]
  H -- "development" --> I["CD: deploy-development + health check"]
  H -- "main / v* tag" --> J["CD: deploy-production + health check"]
```

### Design Principles
- **No duplicate CI runs:** `cd.yml` runs on `workflow_run` only after `CI` completes with `success` on a `push` event to `main`, `development`, or a `v*` tag. Pull requests never trigger CD.
- **Zero paid LLM calls in CI:** All AI tests inject mocked Gemini clients and run offline.
- **Least privilege:** Top-level workflow permissions default to `contents: read`; only `publish-images` requests `packages: write`.
- **No embedded secrets:** Docker images never receive API keys or `.env` files at build time.
- **Action pinning:** Third-party actions are pinned to explicit version tags (`@v4`, `@v3.1.0`, `@0.28.0`, etc.). For stricter supply-chain hardening, run `pinact` or Dependabot to pin to full commit SHAs.

---

## 2. GitHub Actions Workflows

### `.github/workflows/ci.yml`
Runs on: `push` (`main`, `development`, tags `v*.*.*`) and `pull_request` (`main`).

| Job | Checks Performed |
| --- | --- |
| `code-quality` | `npm ci` (backend + frontend), `npm run syntax:check`, `npm run lint`, `npm run format:check` |
| `test` | `mongo:7` service container with health check; `npm run test:unit` (AI mocked unit tests) and `npm run test:integration` (HTTP API + Mongoose schema + live MongoDB ping) |
| `build-and-validate` | `npm run build` (Vite), `docker compose config --quiet`, Hadolint on both Dockerfiles, Docker Buildx builds for backend & frontend images, Trivy vulnerability scans (`HIGH,CRITICAL`, `ignore-unfixed: true`) |
| `security-scan` | `npm audit --omit=dev --audit-level=high` (backend + frontend), Gitleaks secret scanning |

### `.github/workflows/cd.yml`
Runs on: `workflow_run` after `CI` succeeds on `push` to `main`, `development`, or `v*` tags.

| Job | Purpose |
| --- | --- |
| `determine-target` | Resolves commit SHA, short SHA, target GitHub Environment (`development` vs `production`), and GHCR image prefix |
| `publish-images` | Builds and pushes `ghcr.io/<owner>/<repo>-backend` and `-frontend` tagged with `sha-<7-char>`, branch/tag ref, semver (for `v*` tags), and `latest` (for `main`) |
| `deploy-development` | Triggers optional deploy hooks in the `development` GitHub Environment and verifies `HEALTHCHECK_URL` |
| `deploy-production` | Triggers optional deploy hooks in the `production` GitHub Environment and verifies `HEALTHCHECK_URL` |

---

## 3. Environment Variables & Secrets Reference

### Application Runtime Variables (Backend)
| Variable | Required | Default | Purpose |
| --- | --- | --- | --- |
| `PORT` | No | `8080` | HTTP server port |
| `NODE_ENV` | No | `development` (`production` in Dockerfile) | Controls cookie security and static `frontend/dist` serving |
| `mongoatlas_url` | Yes | — | MongoDB Atlas or local MongoDB connection URI |
| `GEMINI_API_KEY` | Yes | — | Google Gemini API key (never log or bake into images) |
| `JWT_SECRET` | Yes | — | Secret key used to sign/verify HTTP-only JWT cookies |
| `CLIENT_URL` | Split hosting | — | Allowed frontend origin for CORS and cross-site cookies |
| `AI_TIMEOUT_MS` | No | `30000` | Per-request Gemini timeout in milliseconds |
| `AI_MAX_RETRIES` | No | `1` | Retry attempts for transient `429`/`502`/`503` AI errors |

### Frontend Build Variable
| Variable | Default | Purpose |
| --- | --- | --- |
| `VITE_API_BASE_URL` | `""` | Backend origin for split hosting (e.g., Vercel → Railway). Leave empty for same-origin Compose proxy or monolith hosting. |

### Test Variable
| Variable | Purpose |
| --- | --- |
| `TEST_MONGO_URI` | Enables the live MongoDB connectivity ping in `tests/db.test.js` (set automatically in CI via `mongo:7` service container) |

### GitHub Environments (`development` and `production`)
Configure under **Settings → Environments**:
- **Secrets (optional):**
  - `BACKEND_DEPLOY_HOOK_URL`: Deploy webhook URL for Railway/Render backend
  - `FRONTEND_DEPLOY_HOOK_URL`: Deploy webhook URL for Vercel frontend
- **Variables (optional):**
  - `VITE_API_BASE_URL`: Public backend URL baked into the frontend GHCR image
  - `HEALTHCHECK_URL`: Public `/health` endpoint URL probed after deployment

---

## 4. Local Docker Build & Run

### Full Stack via Docker Compose
```bash
# Start MongoDB, Backend (:8080), and Frontend (:8081)
GEMINI_API_KEY=your_key_here docker compose up --build

# Check service health
curl http://localhost:8080/health
curl http://localhost:8080/ready
curl http://localhost:8081/healthz

# Tear down (keep DB volume)
docker compose down
```

### Standalone Container Builds
```bash
# Backend image (non-root node user, multi-stage)
docker build -t novamind-backend:local .

# Frontend image (non-root nginx-unprivileged, multi-stage)
docker build -t novamind-frontend:local --build-arg VITE_API_BASE_URL=https://api.example.com ./frontend
```

> **Note:** `frontend/nginx.conf` proxies `/api/` to `http://backend:8080`, intended for Docker Compose / internal container networks. For split hosting (e.g., Vercel + Railway), pass `VITE_API_BASE_URL` at build time and see [DEPLOYMENT.md](../DEPLOYMENT.md).

---

## 5. AI-Specific Validation & Observability

Implemented in `backend/utils/OpenAIresponse.js` and verified in `tests/ai.test.js` and `tests/api.test.js`:
- **Config validation (`validateAIConfig`)**: Checks `GEMINI_API_KEY` and `AI_TIMEOUT_MS` without exposing secret values.
- **Conversation history formatting (`formatConversationContents`)**: Validates roles/content, maps `assistant` → `model`, caps history to the latest 20 messages.
- **Response parsing (`parseAIResponse`)**: Rejects null, empty, whitespace-only, or non-string model outputs (`502 EMPTY_RESPONSE`).
- **Model fallback**: Automatically tries the next configured Gemini model on `404` / unavailable errors.
- **Timeout & retries**: Enforces `AI_TIMEOUT_MS` (`504 AI_TIMEOUT`) and retries transient `429`/`502`/`503` errors with bounded backoff (`429 RATE_LIMITED` after exhaustion).
- **Safe observability (`logAIEvent`)**: Emits structured JSON logs containing `timestamp`, `component`, `event`, `model`, `durationMs`, `status`, `errorCode`, and `attempt`. **Never logs API keys, prompts, or responses.**

---

## 6. Deployment Target Recommendation

Per `DEPLOYMENT.md`, the simplest compatible deployment setup for this repository remains:
- **Backend:** Railway or Render (supports Node/Docker directly, HTTPS out of the box, easy env vars and deploy webhooks).
- **Frontend:** Vercel (already configured via `frontend/vercel.json`) or GitHub Pages/container host using the GHCR image.
- **Database:** MongoDB Atlas (with local `mongo:7` for Docker Compose and CI).

---

## 7. Troubleshooting

| Symptom | Cause | Fix |
| --- | --- | --- |
| `querySrv ENOTFOUND _mongodb._tcp...` | Local/ISP DNS fails SRV lookup | Switch Windows DNS to `8.8.8.8` / `1.1.1.1` or use Atlas's standard non-SRV `mongodb://` connection string |
| Login cookie not saved in local Docker Compose | `NODE_ENV=production` enables `Secure` cookies over plain HTTP | Keep `BACKEND_NODE_ENV=development` (Compose default) for local HTTP testing; use HTTPS in production |
| `npm audit` fails in CI | High/critical advisories in lockfiles | Review advisories and run `npm audit fix` (and `npm audit fix --prefix frontend`), then re-run `npm test` and `npm run build` |
| `publish-images` returns `403` on GHCR | Package permissions not enabled | Check **Settings → Actions → General → Workflow permissions** and ensure the job has `packages: write` |
| `docker build` fails locally on Windows | Docker Desktop Linux engine is stopped | Start Docker Desktop before running `docker build` or `docker compose up` |
| `POST /api/chat` returns `503` | `GEMINI_API_KEY` missing or all models unavailable | Verify `GEMINI_API_KEY` in runtime env (never in `.git` or build args) |
