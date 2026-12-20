# FlashArb Scout / MrFlash — Phone-Local Android Termux & Local Worker Guide

## Architecture Overview

MrFlash runs locally on your Android phone inside **Termux** (`127.0.0.1`), with **zero Railway, Render, Cloud Run, or external cloud backend server dependencies**:

1. **All-in-One Phone Mode (`bash scripts/termux/start-mrflash.sh`):**
   - Runs `server.ts` bound strictly to `127.0.0.1:3000` (configurable via `PORT`).
   - Serves the existing MrFlash website UI, opportunity scanner, and local execution engine directly to your Android phone browser (`http://127.0.0.1:3000`).
2. **Standalone Local Execution Service Mode (`bash scripts/termux/start-mrflash.sh --service-only`):**
   - Runs `android-service.ts` bound strictly to `127.0.0.1:8787` (configurable via `LOCAL_EXECUTOR_PORT` or `--port`).
   - Accepts scanner opportunities ONLY from the MrFlash website scanner (`WEBSITE_SCANNER_ONLY_MODE=true`), verifies live DEX quotes/gas/fees, signs via Turnkey EVM (`@turnkey/sdk-server` + `@turnkey/viem`), and submits directly to configured blockchain RPCs.
3. **Optional Local Worker (`worker.ts`):**
   - Binds strictly to `127.0.0.1:3001` (`WORKER_BIND_HOST=127.0.0.1`) and optionally streams signed HMAC-SHA256 heartbeats to a local `127.0.0.1` endpoint (`LOCAL_HEARTBEAT_URL`). External cloud heartbeat URLs are rejected.

## Environment Setup Checklist (`.env`)

```dotenv
ANDROID_LOCAL_ONLY="true"
LOCAL_EXECUTOR_HOST="127.0.0.1"
LOCAL_EXECUTOR_PORT="8787"
BIND_HOST="127.0.0.1"
PORT="3000"
LOCAL_ALLOWED_ORIGINS="http://127.0.0.1:3000,http://localhost:3000"
WEBSITE_SCANNER_ONLY_MODE="true"

TRUST_WALLET_ADDRESS=""
PROFIT_WALLET_ADDRESS=""
EVM_PROFIT_WALLET=""

# Safety: keep simulation + false until Turnkey, RPCs, contracts, and secrets pass tests
EXECUTION_ENVIRONMENT="simulation"
AUTO_EXECUTE_ENABLED="false"
```

## Quick Start in Termux
```bash
bash scripts/termux/install-termux.sh
bash scripts/termux/start-mrflash.sh
```

To restart cleanly:
```bash
bash scripts/termux/restart-mrflash.sh
```

## Local Health & Inspection
- `curl http://127.0.0.1:3000/api/local-service/health` (or `:8787/api/local-service/health`)
- `curl http://127.0.0.1:3000/healthz`

Note: Execution pauses immediately if Android OS suspends/kills Termux or if the phone loses power. Set Termux Battery usage to **Unrestricted** in Android settings and enable `termux-wake-lock`.
