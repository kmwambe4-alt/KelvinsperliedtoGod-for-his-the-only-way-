import 'dotenv/config';
import express from 'express';
import { ethers } from 'ethers';
import {
  EvmFlashEngine,
  resolveConfiguredProfitWalletAddress,
  validateProfitWalletAddress,
  type SupportedEvmChainId,
} from './server/evmFlashEngine.ts';
import { MultiChainFlashScanner } from './server/multiChainFlashScanner.ts';
import { MevRelayEngine } from './server/mevRelayEngine.ts';
import {
  mevBotOrchestrator,
  type MevInfraComponentId,
  type WebsiteArbitrageOpportunityPayload,
} from './server/mevBotOrchestrator.ts';
import {
  mrFlashBridge,
  type IntegrationOpportunityInput,
} from './server/mrFlashBridge.ts';
import { executionEnvironmentManager } from './server/environmentManager.ts';
import { sharedExecutionGuard } from './server/prioritizationEngine.ts';
import { persistentWorkerStore } from './server/persistentStore.ts';
import { rpcHealthMonitor } from './server/rpcHealthMonitor.ts';
import { logger } from './server/logger.ts';
import {
  ensurePersistentWebsiteScannerSecret,
  isWebsiteScannerOnlyMode,
} from './server/scannerAuth.ts';
import {
  createLocalServiceCorsMiddleware,
  detectAndroidTermuxRuntime,
  ensurePersistentLocalServiceToken,
  getLocalServiceTokenStatus,
  LOCAL_EXECUTOR_DEFAULT_PORT,
  LOCAL_SERVICE_RESTART_EXIT_CODE,
  resolveLocalBindHost,
  resolveLocalExecutorPort,
  verifyLocalExecutorAuth,
} from './server/localAndroidService.ts';
import {
  ensureTurnkeyPublicDefaults,
  turnkeyEvmSigner,
} from './server/turnkeyEvmSigner.ts';

/**
 * MrFlash Android Phone-Only Local Execution Service (Termux-compatible)
 *
 * Runs directly on the user's Android device on 127.0.0.1:<port> with zero Railway,
 * Render, Cloud Run, or hosted backend server dependencies.
 * - Website scanner remains the ONLY source of arbitrage opportunities.
 * - Validates live DEX quotes, Aave V3 eligibility, gas/fees & profit before simulation.
 * - Signs approved transactions via Turnkey EVM (@turnkey/sdk-server + @turnkey/viem).
 */

export async function createAndroidLocalServiceApp(opts?: {
  port?: number;
  bindHost?: string;
}) {
  const startedAt = Date.now();
  const bindHost = resolveLocalBindHost(opts?.bindHost);
  const port = opts?.port ?? resolveLocalExecutorPort(process.argv, LOCAL_EXECUTOR_DEFAULT_PORT);

  const secretBootstrap = ensurePersistentWebsiteScannerSecret();
  if (!secretBootstrap.valid) {
    logger.warn(
      'scannerAuth',
      'android_scanner_secret_failed',
      secretBootstrap.storageError ||
        secretBootstrap.reason ||
        'WEBSITE_SCANNER_SHARED_SECRET bootstrap failed.'
    );
  }

  const localTokenBootstrap = ensurePersistentLocalServiceToken();
  if (!localTokenBootstrap.valid) {
    logger.warn(
      'localAndroidService',
      'android_local_token_failed',
      localTokenBootstrap.storageError || 'LOCAL_EXECUTOR_TOKEN bootstrap failed.'
    );
  }

  ensureTurnkeyPublicDefaults(process.env);
  const evmFlashEngine = new EvmFlashEngine();
  const multiChainScanner = new MultiChainFlashScanner(evmFlashEngine);
  const mevRelayEngine = new MevRelayEngine();
  evmFlashEngine.setMevRelayEngine(mevRelayEngine);
  mevBotOrchestrator.bindEngines({
    mevRelayEngine,
    evmFlashEngine,
  });

  mrFlashBridge.bindEvmFlashEngine(evmFlashEngine);
  mrFlashBridge.bindMultiChainScanner(multiChainScanner);

  await turnkeyEvmSigner.initializeAtStartup().catch(() => null);
  evmFlashEngine.refreshSignerConfig();
  mevBotOrchestrator.syncRuntimeInfra({});

  // Keep live trading disabled unless explicitly armed and all prerequisites pass
  await mrFlashBridge.evaluateStartupAutoExecution().catch(() => null);

  const app = express();
  app.use(
    createLocalServiceCorsMiddleware({
      requireTokenOnCrossOriginMutations: true,
      allowSameOriginWebsite: false,
    })
  );
  app.use(express.json({ limit: '1mb' }));

  const targetChainIds: SupportedEvmChainId[] = [
    'ethereum',
    'base',
    'arbitrum',
    'polygon',
    'bsc',
  ];

  const buildHealthSnapshot = () => {
    const envSnap = executionEnvironmentManager.getSnapshot();
    const bridgeSt = mrFlashBridge.getStatus();
    const evmTurnkey = turnkeyEvmSigner.getStatus();
    const evmCached = evmFlashEngine.getCachedStatusSync();
    const runtime = detectAndroidTermuxRuntime();
    const rpcConnectedCount = evmCached.chains.filter((c) => c.gasPriceGwei !== null).length;

    return {
      ok: true,
      service: 'mrflash-android-local-executor',
      cloudHostingRequired: false,
      bindHost,
      port,
      pid: process.pid,
      uptimeSec: Math.max(0, Math.floor((Date.now() - startedAt) / 1000)),
      runtime,
      mode: envSnap.mode,
      websiteScannerOnlyMode: isWebsiteScannerOnlyMode(),
      autoExecuteEnabled: bridgeSt.autoExecuteEnabled,
      armed: bridgeSt.armed,
      liveExecutionDisabled:
        envSnap.isSimulationOnly || !bridgeSt.armed || !bridgeSt.autoExecuteEnabled,
      scannerSecretConfigured: bridgeSt.sharedSecretConfigured,
      localTokenConfigured: getLocalServiceTokenStatus().valid,
      turnkeyEvmStatus: evmTurnkey.configState,
      turnkeyEvmVerified: evmTurnkey.verified,
      turnkeyApiAuthenticated: evmTurnkey.apiAuthenticated,
      turnkeyWalletVerified: evmTurnkey.walletVerified,
      turnkeySigningAddressVerified: evmTurnkey.signingAddressVerified,
      turnkeyEvmReady: evmTurnkey.readyForSigning,
      turnkeyMissingFields: evmTurnkey.missingFields,
      turnkeyLastError: evmTurnkey.lastError,
      turnkeySignerAddress: evmTurnkey.signerAddress,
      turnkeyWalletId: evmTurnkey.walletId,
      rpcConnectedCount,
      supportedNetworks: ['Ethereum', 'Base', 'Arbitrum', 'Polygon', 'BNB Chain'],
      readinessBreakdown: bridgeSt.readinessBreakdown,
      restartExitCode: LOCAL_SERVICE_RESTART_EXIT_CODE,
      at: Date.now(),
    };
  };

  const requireAuthIfHeaderPresentOrCrossOrigin = (
    req: express.Request,
    res: express.Response
  ): boolean => {
    const auth = verifyLocalExecutorAuth(req);
    if (!auth.ok) {
      res.status(auth.status).json({ ok: false, error: auth.error });
      return false;
    }
    return true;
  };

  app.get('/healthz', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json(buildHealthSnapshot());
  });

  app.get('/api/local-service/health', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json(buildHealthSnapshot());
  });

  const handleLocalAuthCheck = (req: express.Request, res: express.Response) => {
    const auth = verifyLocalExecutorAuth(req);
    res.setHeader('Cache-Control', 'no-store');
    if (!auth.ok) {
      res.status(auth.status).json({
        ok: false,
        authenticated: false,
        verified: false,
        mode: 'split_local_service',
        error: auth.error,
        at: Date.now(),
      });
      return;
    }
    res.json({
      ok: true,
      authenticated: true,
      verified: true,
      authMethod: auth.authMethod || 'bearer_token',
      mode: 'split_local_service',
      bindHost,
      port,
      at: Date.now(),
    });
  };

  app.get('/api/local-service/auth-check', handleLocalAuthCheck);
  app.post('/api/local-service/test-auth', handleLocalAuthCheck);

  app.get('/api/system/status', (_req, res) => {
    mevBotOrchestrator.syncRuntimeInfra({});
    const evmStatus = evmFlashEngine.getCachedStatusSync();
    const envSnap = executionEnvironmentManager.getSnapshot();
    const guardStatus = sharedExecutionGuard.getStatus();
    const bridgeStatus = mrFlashBridge.getStatus();
    const mevBot = mevBotOrchestrator.getPublicStatus();
    const liveTradingEnabled =
      !envSnap.isSimulationOnly &&
      Boolean(evmStatus.liveTradingEnabled || (bridgeStatus.armed && bridgeStatus.autoExecuteEnabled));
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      operationalState: envSnap.isSimulationOnly
        ? 'SIMULATION DRY-RUN'
        : liveTradingEnabled
          ? 'LIVE TRADING ENABLED'
          : 'LIVE DATA CONNECTED',
      liveTradingEnabled,
      profitWalletAddress:
        evmStatus.designatedWallet ?? resolveConfiguredProfitWalletAddress() ?? null,
      environment: envSnap,
      evm: {
        rpcConnected: evmStatus.rpcConnected,
        authorized: evmStatus.authorized,
        liveTradingEnabled: evmStatus.liveTradingEnabled,
        signerAddress: evmStatus.signerAddress,
        maxGasPriceGwei: evmStatus.maxGasPriceGwei,
        deployedChainsCount: evmStatus.chains.filter((c) => c.deployedOnChain).length,
        fundedChainsCount: evmStatus.chains.filter((c) => (c.signerNativeBalance ?? 0) >= 0.0005).length,
        lastError: evmStatus.lastError,
      },
      guardStatus,
      riskConfig: sharedExecutionGuard.getConfig(),
      mevBot,
      integration: bridgeStatus,
      at: Date.now(),
    });
  });

  app.get('/api/risk/config', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      config: sharedExecutionGuard.getConfig(),
      guardStatus: sharedExecutionGuard.getStatus(),
      at: Date.now(),
    });
  });

  app.post('/api/risk/config', (req, res) => {
    if (!requireAuthIfHeaderPresentOrCrossOrigin(req, res)) return;
    try {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const parseList = (raw: unknown): string[] | undefined => {
        if (raw === undefined) return undefined;
        if (Array.isArray(raw)) return raw.map((x) => String(x).trim()).filter(Boolean);
        return String(raw)
          .split(',')
          .map((x) => x.trim())
          .filter(Boolean);
      };
      sharedExecutionGuard.updateConfig({
        maxConcurrentExposureUsd:
          body.maxConcurrentExposureUsd !== undefined ? Number(body.maxConcurrentExposureUsd) : undefined,
        maxConcurrentTransactions:
          body.maxConcurrentTransactions !== undefined ? Number(body.maxConcurrentTransactions) : undefined,
        dailyLossLimitUsd:
          body.dailyLossLimitUsd !== undefined ? Number(body.dailyLossLimitUsd) : undefined,
        maxPriceImpactPct:
          body.maxPriceImpactPct !== undefined ? Number(body.maxPriceImpactPct) : undefined,
        maxSlippagePct:
          body.maxSlippagePct !== undefined ? Number(body.maxSlippagePct) : undefined,
        minNetProfitUsd:
          body.minNetProfitUsd !== undefined ? Number(body.minNetProfitUsd) : undefined,
        maxGasPriceGwei:
          body.maxGasPriceGwei !== undefined ? Number(body.maxGasPriceGwei) : undefined,
        maxGasCostUsd:
          body.maxGasCostUsd !== undefined ? Number(body.maxGasCostUsd) : undefined,
        approvedTokens: parseList(body.approvedTokens),
        approvedNetworks: parseList(body.approvedNetworks),
      });
      const cfg = sharedExecutionGuard.getConfig();
      evmFlashEngine.updateLimits({ maxGasPriceGwei: cfg.maxGasPriceGwei });
      res.setHeader('Cache-Control', 'no-store');
      res.json({
        config: cfg,
        guardStatus: sharedExecutionGuard.getStatus(),
        mevBotStatus: mevBotOrchestrator.getPublicStatus(),
        at: Date.now(),
      });
    } catch (err) {
      res.status(400).json({
        ok: false,
        error: err instanceof Error ? err.message : 'Invalid risk configuration',
      });
    }
  });

  app.get('/api/local-service/trades', (req, res) => {
    if (!requireAuthIfHeaderPresentOrCrossOrigin(req, res)) return;
    const limit = Math.max(1, Math.min(200, Number(req.query.limit) || 50));
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      ok: true,
      trades: persistentWorkerStore.getRecentTrades(limit),
      counters: persistentWorkerStore.getState().counters,
      at: Date.now(),
    });
  });

  app.get('/api/integration/status', (req, res) => {
    if (!requireAuthIfHeaderPresentOrCrossOrigin(req, res)) return;
    res.setHeader('Cache-Control', 'no-store');
    res.json(mrFlashBridge.getStatus());
  });

  /**
   * Scanner-only opportunity ingestion endpoint:
   * - Requires X-Website-Scanner-Key or verified local Bearer token
   * - Enforces WEBSITE_SCANNER_ONLY_MODE (rejects non-website sources)
   * - Validates live DEX quotes, fees/gas net profit, Aave V3 eligibility, simulation,
   *   and executes via Turnkey EVM signer only when armed and approved by policy.
   */
  app.post('/api/integration/opportunities', async (req, res) => {
    const auth = verifyLocalExecutorAuth(req);
    if (!auth.ok) {
      res.status(auth.status).json({ ok: false, error: auth.error });
      return;
    }
    try {
      const summary = await mrFlashBridge.ingestOpportunities(
        req.body as
          | IntegrationOpportunityInput
          | IntegrationOpportunityInput[]
          | { opportunities?: IntegrationOpportunityInput[] }
      );
      res.status(202).json(summary);
    } catch (err) {
      res.status(400).json({
        ok: false,
        error: err instanceof Error ? err.message : 'Invalid opportunity payload',
      });
    }
  });

  app.post('/api/integration/auto-execute', async (req, res) => {
    if (!requireAuthIfHeaderPresentOrCrossOrigin(req, res)) return;
    const enabled = Boolean(req.body?.enabled);
    const out = await mrFlashBridge.setAutoExecuteEnabled(enabled);
    res.status(out.ok ? 200 : 422).json(out);
  });

  app.get('/api/environment', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json(executionEnvironmentManager.getSnapshot());
  });

  app.post('/api/environment/mode', (req, res) => {
    if (!requireAuthIfHeaderPresentOrCrossOrigin(req, res)) return;
    const mode = String(req.body?.mode || '').trim().toLowerCase();
    if (mode !== 'mainnet' && mode !== 'testnet' && mode !== 'simulation') {
      res.status(400).json({ ok: false, error: 'Invalid mode: must be mainnet, testnet, or simulation' });
      return;
    }
    res.json(executionEnvironmentManager.setMode(mode));
  });

  app.get('/api/turnkey/evm/status', (_req, res) => {
    evmFlashEngine.refreshSignerConfig();
    mevBotOrchestrator.syncRuntimeInfra({});
    const turnkey = turnkeyEvmSigner.getStatus();
    const bridgeStatus = mrFlashBridge.getStatus();
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      ok: true,
      turnkey,
      missingFields: turnkey.missingFields,
      readinessBreakdown: bridgeStatus.readinessBreakdown,
      liveTradingDisabled:
        executionEnvironmentManager.isSimulationMode() ||
        !bridgeStatus.armed ||
        !bridgeStatus.autoExecuteEnabled,
      executionEnvironment: executionEnvironmentManager.getMode(),
    });
  });

  app.post('/api/turnkey/evm/verify-signer', async (req, res) => {
    if (!requireAuthIfHeaderPresentOrCrossOrigin(req, res)) return;
    const verification = await turnkeyEvmSigner.verifyConfiguredSigner(true);
    evmFlashEngine.refreshSignerConfig();
    mevBotOrchestrator.syncRuntimeInfra({});
    const turnkey = turnkeyEvmSigner.getStatus();
    const bridgeStatus = mrFlashBridge.getStatus();
    res.setHeader('Cache-Control', 'no-store');
    res.status(verification.verified ? 200 : 422).json({
      ok: verification.verified,
      verification,
      turnkey,
      missingFields: turnkey.missingFields,
      readinessBreakdown: bridgeStatus.readinessBreakdown,
      liveTradingDisabled:
        executionEnvironmentManager.isSimulationMode() ||
        !bridgeStatus.armed ||
        !bridgeStatus.autoExecuteEnabled,
      executionEnvironment: executionEnvironmentManager.getMode(),
    });
  });

  app.post('/api/turnkey/evm/verify-signature', async (req, res) => {
    if (!requireAuthIfHeaderPresentOrCrossOrigin(req, res)) return;
    const result = await turnkeyEvmSigner.signAndVerifyTestMessage({ forceReverify: true });
    evmFlashEngine.refreshSignerConfig();
    mevBotOrchestrator.syncRuntimeInfra({});
    const bridgeStatus = mrFlashBridge.getStatus();
    res.setHeader('Cache-Control', 'no-store');
    res.status(result.verified ? 200 : 422).json({
      ok: result.verified,
      result,
      turnkey: turnkeyEvmSigner.getStatus(),
      missingFields: result.missingFields,
      readinessBreakdown: bridgeStatus.readinessBreakdown,
      liveTradingDisabled:
        executionEnvironmentManager.isSimulationMode() ||
        !bridgeStatus.armed ||
        !bridgeStatus.autoExecuteEnabled,
      executionEnvironment: executionEnvironmentManager.getMode(),
    });
  });

  app.post('/api/turnkey/evm/test-sign-tx', async (req, res) => {
    if (!requireAuthIfHeaderPresentOrCrossOrigin(req, res)) return;
    const reqChainId = Number(req.body?.chainId);
    const allowedChainIds = new Set([1, 8453, 42161, 137, 56]);
    const chainIdNum = allowedChainIds.has(reqChainId) ? reqChainId : 8453;
    const result = await turnkeyEvmSigner.testSignTransactionWithoutBroadcast({
      chainIdNum,
      forceReverify: true,
    });
    evmFlashEngine.refreshSignerConfig();
    mevBotOrchestrator.syncRuntimeInfra({});
    const bridgeStatus = mrFlashBridge.getStatus();
    res.setHeader('Cache-Control', 'no-store');
    res.status(result.signed ? 200 : 422).json({
      ok: result.signed,
      result,
      turnkey: turnkeyEvmSigner.getStatus(),
      missingFields: result.missingFields,
      readinessBreakdown: bridgeStatus.readinessBreakdown,
      liveTradingDisabled:
        executionEnvironmentManager.isSimulationMode() ||
        !bridgeStatus.armed ||
        !bridgeStatus.autoExecuteEnabled,
      executionEnvironment: executionEnvironmentManager.getMode(),
    });
  });

  app.get('/api/turnkey/evm/diagnostics', async (_req, res) => {
    evmFlashEngine.refreshSignerConfig();
    evmFlashEngine.reloadContractsFromEnv();
    mevBotOrchestrator.syncRuntimeInfra({});
    const chainContracts = await Promise.all(
      targetChainIds.map((c) => evmFlashEngine.inspectChainContract(c))
    );
    const turnkey = turnkeyEvmSigner.getStatus();
    const bridgeStatus = mrFlashBridge.getStatus();
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      ok: true,
      cloudHostingRequired: false,
      bindHost,
      port,
      turnkey,
      missingTurnkeyFields: turnkey.missingFields,
      readinessBreakdown: bridgeStatus.readinessBreakdown,
      websiteScannerOnlyMode: isWebsiteScannerOnlyMode(),
      scannerSecretConfigured: bridgeStatus.sharedSecretConfigured,
      scannerSecretLength: bridgeStatus.sharedSecretLength,
      scannerSecretSource: bridgeStatus.sharedSecretSource,
      localTokenConfigured: getLocalServiceTokenStatus().valid,
      targetChainsReadiness: evmFlashEngine.evaluateTargetChainsReadiness(),
      chainContracts,
      liveTradingDisabled:
        executionEnvironmentManager.isSimulationMode() ||
        !bridgeStatus.armed ||
        !bridgeStatus.autoExecuteEnabled,
      executionEnvironment: executionEnvironmentManager.getMode(),
    });
  });

  app.get('/api/evm/flash-engine/status', async (_req, res) => {
    try {
      const status = await evmFlashEngine.getStatus();
      res.setHeader('Cache-Control', 'no-store');
      res.json(status);
    } catch {
      res.status(502).json({ ok: false, error: 'Unable to inspect EVM flash-loan contracts' });
    }
  });

  app.post('/api/evm/flash-engine/set-recipient', (req, res) => {
    if (!requireAuthIfHeaderPresentOrCrossOrigin(req, res)) return;
    try {
      const { designatedWallet } = req.body as { designatedWallet?: string };
      if (!designatedWallet) {
        res.status(400).json({ ok: false, error: 'Missing designatedWallet' });
        return;
      }
      res.json(evmFlashEngine.setDesignatedWallet(designatedWallet));
    } catch (err) {
      res.status(400).json({
        ok: false,
        error: err instanceof Error ? err.message : 'Invalid EVM wallet address',
      });
    }
  });

  app.post('/api/evm/flash-engine/resume', (req, res) => {
    if (!requireAuthIfHeaderPresentOrCrossOrigin(req, res)) return;
    const mbSt = mevBotOrchestrator.getPublicStatus();
    if (mbSt.emergencyStopped) {
      res.status(409).json({
        ok: false,
        error: 'Cannot resume EVM Auto-Trading while Emergency Stop is active.',
      });
      return;
    }
    if (mbSt.transactionsPaused) {
      res.status(409).json({
        ok: false,
        error: 'Transactions are currently paused (click Resume Transactions first).',
      });
      return;
    }
    if (executionEnvironmentManager.isSimulationMode()) {
      res.status(422).json({
        ok: false,
        error: 'Cannot resume live EVM Auto-Trading in SIMULATION DRY-RUN mode.',
      });
      return;
    }
    const guardSt = sharedExecutionGuard.getStatus();
    if (guardSt.circuitBreakerTripped) {
      res.status(422).json({
        ok: false,
        error: `Risk circuit breaker is tripped: ${guardSt.circuitBreakerReason || 'halted'}`,
      });
      return;
    }
    res.json(evmFlashEngine.resume());
  });

  app.post('/api/evm/flash-engine/revoke', async (req, res) => {
    if (!requireAuthIfHeaderPresentOrCrossOrigin(req, res)) return;
    await mrFlashBridge.setAutoExecuteEnabled(false);
    res.json(evmFlashEngine.revoke());
  });

  app.post('/api/evm/flash-engine/limits', (req, res) => {
    if (!requireAuthIfHeaderPresentOrCrossOrigin(req, res)) return;
    try {
      res.json(evmFlashEngine.updateLimits(req.body ?? {}));
    } catch (err) {
      res.status(400).json({
        ok: false,
        error: err instanceof Error ? err.message : 'Invalid EVM limits payload',
      });
    }
  });

  app.get('/api/mev-bot/status', (_req, res) => {
    mevBotOrchestrator.syncRuntimeInfra({});
    res.setHeader('Cache-Control', 'no-store');
    res.json(mevBotOrchestrator.getPublicStatus());
  });

  app.post('/api/mev-bot/component/:id', (req, res) => {
    if (!requireAuthIfHeaderPresentOrCrossOrigin(req, res)) return;
    try {
      const id = String(req.params.id || '') as MevInfraComponentId;
      const component = mevBotOrchestrator.configureComponent(id, req.body ?? {});
      res.json({ ok: true, component, status: mevBotOrchestrator.getPublicStatus() });
    } catch (err) {
      res.status(400).json({
        ok: false,
        error: err instanceof Error ? err.message : 'Failed to configure component',
      });
    }
  });

  app.post('/api/mev-bot/component/:id/test', async (req, res) => {
    if (!requireAuthIfHeaderPresentOrCrossOrigin(req, res)) return;
    try {
      const id = String(req.params.id || '') as MevInfraComponentId;
      const component = await mevBotOrchestrator.testComponentConnection(id);
      res.json({
        ok: component.status === 'connected',
        component,
        status: mevBotOrchestrator.getPublicStatus(),
      });
    } catch (err) {
      res.status(400).json({
        ok: false,
        error: err instanceof Error ? err.message : 'Component test failed',
      });
    }
  });

  app.post('/api/mev-bot/component/:id/disconnect', (req, res) => {
    if (!requireAuthIfHeaderPresentOrCrossOrigin(req, res)) return;
    try {
      const id = String(req.params.id || '') as MevInfraComponentId;
      const component = mevBotOrchestrator.disconnectComponent(id);
      res.json({ ok: true, component, status: mevBotOrchestrator.getPublicStatus() });
    } catch (err) {
      res.status(400).json({
        ok: false,
        error: err instanceof Error ? err.message : 'Failed to disconnect component',
      });
    }
  });

  app.post('/api/mev-bot/connect', async (req, res) => {
    if (!requireAuthIfHeaderPresentOrCrossOrigin(req, res)) return;
    try {
      const status = await mevBotOrchestrator.connectBot();
      res.json({ ok: true, status });
    } catch (err) {
      res.status(400).json({
        ok: false,
        error: err instanceof Error ? err.message : 'Cannot connect MEV bot',
        status: mevBotOrchestrator.getPublicStatus(),
      });
    }
  });

  app.post('/api/mev-bot/disconnect', (req, res) => {
    if (!requireAuthIfHeaderPresentOrCrossOrigin(req, res)) return;
    const status = mevBotOrchestrator.disconnectBot();
    res.json({ ok: true, status });
  });

  app.post('/api/mev-bot/auto-exec', async (req, res) => {
    if (!requireAuthIfHeaderPresentOrCrossOrigin(req, res)) return;
    try {
      const enabled = Boolean(req.body?.enabled);
      mevBotOrchestrator.syncRuntimeInfra({});
      if (!enabled) {
        await mrFlashBridge.setAutoExecuteEnabled(false);
        const status = mevBotOrchestrator.setAutoExecution(false);
        res.json({ ok: true, status, integration: mrFlashBridge.getStatus() });
        return;
      }
      const bridgeCheck = await mrFlashBridge.setAutoExecuteEnabled(true);
      if (!bridgeCheck.ok) {
        mevBotOrchestrator.syncIntegrationArmState(false);
        res.status(422).json({
          ok: false,
          error: bridgeCheck.error || 'MEV auto-execution prerequisite validation failed.',
          reasons: bridgeCheck.reasons ?? [],
          status: mevBotOrchestrator.getPublicStatus(),
          integration: bridgeCheck.status,
        });
        return;
      }
      if (!mevBotOrchestrator.getPublicStatus().botConnected) {
        await mevBotOrchestrator.connectBot();
      }
      const status = mevBotOrchestrator.setAutoExecution(true);
      res.json({ ok: true, status, integration: bridgeCheck.status });
    } catch (err) {
      res.status(400).json({
        ok: false,
        error: err instanceof Error ? err.message : 'Cannot toggle MEV bot automatic execution',
        status: mevBotOrchestrator.getPublicStatus(),
        integration: mrFlashBridge.getStatus(),
      });
    }
  });

  app.post('/api/mev-bot/pause', async (req, res) => {
    if (!requireAuthIfHeaderPresentOrCrossOrigin(req, res)) return;
    const paused = Boolean(req.body?.paused);
    if (!paused && mevBotOrchestrator.getPublicStatus().emergencyStopped) {
      res.status(409).json({
        ok: false,
        error: 'Emergency Stop is active. Reconnect the MEV Bot before resuming transactions.',
        status: mevBotOrchestrator.getPublicStatus(),
        integration: mrFlashBridge.getStatus(),
      });
      return;
    }
    if (paused) {
      evmFlashEngine.revoke();
      await mrFlashBridge.setAutoExecuteEnabled(false);
    }
    const status = mevBotOrchestrator.pauseAllTransactions(paused);
    res.json({ ok: true, status, integration: mrFlashBridge.getStatus() });
  });

  app.post('/api/mev-bot/emergency-stop', async (req, res) => {
    if (!requireAuthIfHeaderPresentOrCrossOrigin(req, res)) return;
    const reason =
      typeof req.body?.reason === 'string' && req.body.reason.trim()
        ? req.body.reason.trim()
        : 'MEV Bot Emergency Stop triggered by user';
    await mrFlashBridge.setAutoExecuteEnabled(false);
    const status = mevBotOrchestrator.emergencyStop(reason);
    res.json({ ok: true, status, integration: mrFlashBridge.getStatus() });
  });

  app.post('/api/mev-bot/verify-opportunity', (req, res) => {
    if (!requireAuthIfHeaderPresentOrCrossOrigin(req, res)) return;
    const payload = req.body as WebsiteArbitrageOpportunityPayload;
    const expectedWallet =
      typeof req.body?.expectedWallet === 'string' ? req.body.expectedWallet : undefined;
    const check = mevBotOrchestrator.validateOpportunityPayload(payload, { expectedWallet });
    if (!check.ok) {
      res.status(403).json({
        ok: false,
        code: check.code,
        reason: check.reason,
        status: mevBotOrchestrator.getPublicStatus(),
      });
      return;
    }
    res.json({
      ok: true,
      opportunityId: payload.opportunityId,
      sourceSystem: payload.sourceSystem,
    });
  });

  app.post('/api/mev-bot/verify-wallet-match', (req, res) => {
    if (!requireAuthIfHeaderPresentOrCrossOrigin(req, res)) return;
    const rawAddr = req.body?.address ?? req.body?.connectedWallet;
    const candidateAddress = typeof rawAddr === 'string' ? rawAddr.trim() : undefined;
    const result = mevBotOrchestrator.verifyWalletMatch(candidateAddress);
    if (!result.matched) {
      res.status(403).json({
        ok: false,
        ...result,
        status: mevBotOrchestrator.getPublicStatus(),
      });
      return;
    }
    res.json({
      ok: true,
      ...result,
      status: mevBotOrchestrator.getPublicStatus(),
    });
  });

  app.post('/api/mev-bot/sync-connected-wallet', async (req, res) => {
    if (!requireAuthIfHeaderPresentOrCrossOrigin(req, res)) return;
    try {
      const body = (req.body ?? {}) as {
        providerName?: string;
        address?: string | null;
        network?: string;
        chainId?: string | number | null;
        forceRebindConfiguredWallet?: boolean;
      };
      const status = mevBotOrchestrator.syncConnectedWalletSession({
        providerName: body.providerName || 'Trust Wallet',
        address: body.address ?? null,
        network: body.network,
        chainId: body.chainId,
        forceRebindConfiguredWallet: Boolean(body.forceRebindConfiguredWallet),
      });
      if (body.forceRebindConfiguredWallet && body.address) {
        await mevBotOrchestrator.testComponentConnection('wallet_address').catch(() => {});
      }
      res.json({ ok: true, status: mevBotOrchestrator.getPublicStatus() ?? status });
    } catch (err) {
      res.status(400).json({
        ok: false,
        error: err instanceof Error ? err.message : 'Unable to sync connected wallet',
      });
    }
  });

  app.get('/api/profit-wallet', (_req, res) => {
    const evmDiag = evmFlashEngine.getDiagnostics();
    const botStatus = mevBotOrchestrator.getPublicStatus();
    const explicitTrust = resolveConfiguredProfitWalletAddress() && process.env.TRUST_WALLET_ADDRESS?.trim()
      ? validateProfitWalletAddress(process.env.TRUST_WALLET_ADDRESS.trim())
      : null;
    const resolved =
      explicitTrust || evmDiag.designatedWallet || botStatus.profitWalletAddress || resolveConfiguredProfitWalletAddress() || null;
    const signerAddr = evmDiag.signerAddress || null;
    const distinctFromSigner = Boolean(
      resolved &&
        signerAddr &&
        ethers.isAddress(resolved) &&
        ethers.isAddress(signerAddr) &&
        ethers.getAddress(resolved) !== ethers.getAddress(signerAddr)
    );
    const deployedChains = evmDiag.chains.filter((c) => c.deployedOnChain);
    const contractProfitDestinationVerified = Boolean(
      deployedChains.length > 0 &&
        resolved &&
        deployedChains.every(
          (c) =>
            Boolean(c.profitDestination) &&
            ethers.getAddress(c.profitDestination!) === ethers.getAddress(resolved)
        )
    );
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      ok: true,
      configured: Boolean(resolved),
      profitWalletAddress: resolved,
      trustWalletAddress: explicitTrust,
      trustWalletStatus: resolved && distinctFromSigner ? 'CONFIGURED' : resolved ? 'INVALID' : 'NOT CONFIGURED',
      signerAddress: signerAddr,
      distinctFromSigner,
      deployedContractsCount: deployedChains.length,
      contractProfitDestinationVerified,
      contractVerificationNote:
        deployedChains.length === 0
          ? 'No deployed FlashLoanArbitrageExecutor contracts configured — on-chain profitDestination() unverified'
          : contractProfitDestinationVerified
            ? `Verified on-chain profitDestination() matches Trust Wallet on ${deployedChains.length} chain(s)`
            : 'Deployed executor profitDestination() does not match configured Trust Wallet on all chains',
      valid: Boolean(resolved && distinctFromSigner),
      mevBotWalletAddress: botStatus.walletAddress,
      evmDesignatedWallet: evmDiag.designatedWallet,
    });
  });

  app.post('/api/profit-wallet', async (req, res) => {
    if (!requireAuthIfHeaderPresentOrCrossOrigin(req, res)) return;
    try {
      const raw =
        (req.body as { address?: string; profitWalletAddress?: string } | undefined)?.address ??
        (req.body as { address?: string; profitWalletAddress?: string } | undefined)?.profitWalletAddress;
      const clean = validateProfitWalletAddress(raw);
      const evmStatus = evmFlashEngine.setProfitWalletOnly(clean);
      mevBotOrchestrator.configureComponent('wallet_address', { endpointOrAddress: clean });
      await mevBotOrchestrator.testComponentConnection('wallet_address');
      const mevBotStatus = mevBotOrchestrator.getPublicStatus();
      res.json({
        ok: true,
        profitWalletAddress: clean,
        evmStatus,
        mevBotStatus,
      });
    } catch (err) {
      res.status(400).json({
        ok: false,
        error: err instanceof Error ? err.message : 'Invalid profit wallet address',
      });
    }
  });

  app.post('/api/emergency-stop', async (req, res) => {
    if (!requireAuthIfHeaderPresentOrCrossOrigin(req, res)) return;
    const evmStatus = evmFlashEngine.revoke();
    const mevBotStatus = mevBotOrchestrator.emergencyStop(
      'Local Android Service Emergency Stop'
    );
    const integrationOut = await mrFlashBridge.setAutoExecuteEnabled(false);
    res.json({
      ok: true,
      haltedAt: Date.now(),
      evm: evmStatus,
      mevBot: mevBotStatus,
      integration: integrationOut.status,
    });
  });

  app.post('/api/cross-chain/execute', (_req, res) => {
    res.status(501).json({
      ok: false,
      error: 'Cross-chain atomic flash-loan arbitrage is disabled (single-chain atomic EVM only).',
    });
  });

  let activeServer: ReturnType<typeof app.listen> | null = null;

  app.post('/api/local-service/restart', (req, res) => {
    if (!requireAuthIfHeaderPresentOrCrossOrigin(req, res)) return;
    persistentWorkerStore.saveAll();
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      ok: true,
      restarting: true,
      exitCode: LOCAL_SERVICE_RESTART_EXIT_CODE,
      message: 'Local Android execution service restarting.',
    });
    if (activeServer) {
      setTimeout(() => {
        rpcHealthMonitor.stop();
        persistentWorkerStore.saveAll();
        activeServer?.close(() => process.exit(LOCAL_SERVICE_RESTART_EXIT_CODE));
        setTimeout(() => process.exit(LOCAL_SERVICE_RESTART_EXIT_CODE), 1_000).unref?.();
      }, 300);
    }
  });

  return {
    app,
    bindHost,
    port,
    evmFlashEngine,
    attachRestartAndListen: () =>
      new Promise<{ close: () => Promise<void> }>((resolve, reject) => {
        const server = app.listen(port, bindHost, () => {
          activeServer = server;
          logger.info(
            'localAndroidService',
            'started',
            `MrFlash Android Local Service listening on http://${bindHost}:${port} (profitWallet=${resolveConfiguredProfitWalletAddress() || 'unconfigured'})`
          );
          resolve({
            close: () =>
              new Promise<void>((resClose) => {
                rpcHealthMonitor.stop();
                persistentWorkerStore.saveAll();
                server.close(() => resClose());
              }),
          });
        });

        server.on('error', (err) => reject(err));

        const shutdown = () => {
          rpcHealthMonitor.stop();
          persistentWorkerStore.saveAll();
          server.close(() => process.exit(0));
          setTimeout(() => process.exit(0), 2_000).unref?.();
        };
        process.once('SIGINT', shutdown);
        process.once('SIGTERM', shutdown);
      }),
  };
}

const isMainEntry =
  typeof process !== 'undefined' &&
  Array.isArray(process.argv) &&
  process.argv[1]?.endsWith('android-service.ts');

if (isMainEntry) {
  createAndroidLocalServiceApp()
    .then((svc) => svc.attachRestartAndListen())
    .then(() => {
      const host = resolveLocalBindHost(process.env.LOCAL_EXECUTOR_HOST);
      const port = resolveLocalExecutorPort(process.argv, LOCAL_EXECUTOR_DEFAULT_PORT);
      console.log(`MrFlash Android Local Execution Service active on http://${host}:${port}`);
      console.log(`Live trading status: ${executionEnvironmentManager.isSimulationMode() ? 'DISABLED (simulation)' : 'GATED BY STARTUP CHECKS'}`);
      console.log('To pair a cross-origin browser tab, read your local token with: sed -n "1p" data/.mrflash-local-token');
    })
    .catch((err) => {
      console.error(
        'Failed to start MrFlash Android Local Execution Service:',
        err instanceof Error ? err.message : err
      );
      process.exit(1);
    });
}
