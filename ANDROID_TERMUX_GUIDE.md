# MrFlash — Android Phone-Only Local Execution Guide (Termux)

MrFlash runs completely on your Android phone using **Termux + Node.js** bound strictly to loopback (`127.0.0.1`).  
**No Railway, Render, Cloud Run, or external cloud backend server is required.**

---

## 1. Architecture on Your Android Phone

- **MrFlash Website (UI + Opportunity Scanner):** Runs in your Android browser (e.g. Chrome on Android) at `http://127.0.0.1:3000`. Remains the **only** source of arbitrage opportunities.
- **Local Execution Service (`127.0.0.1`):** Runs locally inside Termux (`server.ts` all-in-one on `127.0.0.1:3000` or standalone `android-service.ts` on `127.0.0.1:8787`). Validates quotes, gas/fees, Aave V3 eligibility, simulates, and signs only approved opportunities.
- **Turnkey Signer:** Authenticates and signs EVM transactions directly from your phone's local backend via `@turnkey/sdk-server` and `@turnkey/viem` (with Solana signing kept strictly separate).
- **Blockchain RPC & Smart Contracts:** Connects directly from your phone to configured Ethereum, Base, Arbitrum, Polygon, and BNB Chain RPC providers and deployed `FlashLoanArbitrageExecutor` contracts.

---

## 2. Install & Bootstrap in Termux

Open **Termux** on your Android device (prefer the F-Droid / GitHub build rather than outdated Play Store builds):

```bash
cd ~/mrflash   # or your cloned project directory
bash scripts/termux/install-termux.sh
```

What `install-termux.sh` does automatically:
1. Installs `nodejs-lts`, `openssl`, and `git` via `pkg`.
2. Installs project dependencies (`npm install`).
3. Creates `.env` from `.env.example` with owner-only permissions (`chmod 600 .env`).
4. Generates persistent 64-character hexadecimal secrets (`WEBSITE_SCANNER_SHARED_SECRET` and `LOCAL_EXECUTOR_TOKEN`) directly into `.env` and `data/` without printing them to the screen.
5. Builds the production frontend (`npm run build`).

---

## 3. Exact Environment Variables (`.env`)

Edit `.env` securely inside Termux (`nano .env`):

### Phone-Local Network & Safety Settings
```dotenv
ANDROID_LOCAL_ONLY="true"
LOCAL_EXECUTOR_HOST="127.0.0.1"
LOCAL_EXECUTOR_PORT="8787"
BIND_HOST="127.0.0.1"
PORT="3000"
LOCAL_EXECUTOR_URL=""
LOCAL_ALLOWED_ORIGINS="http://127.0.0.1:3000,http://localhost:3000"

# Generated automatically by install-termux.sh (64 hex chars, never share or commit):
WEBSITE_SCANNER_SHARED_SECRET="..."
LOCAL_EXECUTOR_TOKEN="..."

# Website scanner remains the ONLY source of opportunities:
WEBSITE_SCANNER_ONLY_MODE="true"

# Keep live trading disabled until Turnkey, RPCs, contracts & health checks pass:
EXECUTION_ENVIRONMENT="simulation"
AUTO_EXECUTE_ENABLED="false"
```

### Turnkey Configuration (Preserved Public IDs + Private Secret on Phone Only)
```dotenv
TURNKEY_ORGANIZATION_ID="cc6575b1-fa7d-42f5-8ccd-8dda626bfde6"
TURNKEY_API_PUBLIC_KEY="034626241527dfb555fb4c2f6bef9e7dc7ca1baed61388f902572d2c57cbb6966a"
TURNKEY_WALLET_ID="09f51ebf-2218-5fd2-b75e-051abb150f30"
TURNKEY_SIGN_WITH="0x3E1f2934cb8528539DB67f26E7ce19fBB3Cf3843"
TURNKEY_AUTHENTICATION_CONFIG_ID="..."

# Enter your private key ONLY inside Termux .env (never commit, log, or paste in the website UI):
TURNKEY_API_PRIVATE_KEY=""
```

### Profit Destination & Target EVM RPCs / Contracts
```dotenv
TRUST_WALLET_ADDRESS=""
PROFIT_WALLET_ADDRESS=""
ETH_RPC_URL="https://..."
BASE_RPC_URL="https://..."
ARBITRUM_RPC_URL="https://..."
POLYGON_RPC_URL="https://..."
BSC_RPC_URL="https://..."

EVM_ARB_CONTRACT_ETHEREUM="0x..."
EVM_ARB_CONTRACT_BASE="0x..."
EVM_ARB_CONTRACT_ARBITRUM="0x..."
EVM_ARB_CONTRACT_POLYGON="0x..."
EVM_ARB_CONTRACT_BSC="0x..."
```

Keep `.env` restricted to your Termux user:
```bash
chmod 600 .env data/.mrflash-scanner-secret data/.mrflash-local-token
```

---

## 4. One-Command Startup & Restart

### Recommended Mode — All-in-One on Phone (`http://127.0.0.1:3000`)
```bash
bash scripts/termux/start-mrflash.sh
```
Then open **`http://127.0.0.1:3000`** in Chrome on your Android phone. Because the website and local execution API share `127.0.0.1:3000`, everything connects immediately without needing cross-origin setup.

### Split Mode — Standalone Local Execution Service (`http://127.0.0.1:8787`)
If you prefer running the execution service standalone:
```bash
bash scripts/termux/start-mrflash.sh --service-only
```
1. Open the website in your Android browser and switch to **Connections → Android Phone-Only Local Execution Service (Termux)**.
2. Select **Split Termux Service (`127.0.0.1:8787`)**.
3. Retrieve your local pairing token inside Termux (only when pairing):
   ```bash
   sed -n '1p' data/.mrflash-local-token
   ```
4. Paste the token into the **Session-Only Local Bearer Token** field (stored only in browser memory for that tab; never saved to `localStorage`) and click **Test Local Service**.

### Clean Restart
- From the website: open **Connections → Restart Local Service** (triggers exit code `75`, which `start-mrflash.sh` cleanly restarts in ~1 second).
- From Termux:
  ```bash
  bash scripts/termux/restart-mrflash.sh
  ```

---

## 5. Android Battery Optimization & Background Execution Limits

- Open Android **Settings → Apps → Termux → Battery** and select **Unrestricted** so Android Doze/App Standby does not aggressively freeze Node.js.
- Install **Termux:API** if desired so `start-mrflash.sh` can acquire `termux-wake-lock` automatically.
- **Important Reality Check:** Android still owns the process lifecycle. **Execution stops if Android kills Termux due to memory pressure, battery saver rules, or if your phone loses power.** The website automatically detects this via `/api/local-service/health` and displays an alert banner (`Android Local Execution Service Stopped or Unreachable`) until Termux restarts.
