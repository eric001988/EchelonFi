import {
  checkPgHealth,
  createClickHouseClient,
  createPgPool,
  maskSecret,
  recordUserOperationLog,
} from '@echelonfi/service-kit';
import { buildAccountServiceApp } from './app.js';
import { loadAccountServiceConfig } from './config.js';
import { AesGcmCipher } from './crypto/aes-gcm.js';
import { JwtKeyManager } from './crypto/jwt.js';
import { PgAccountRepository } from './db/repository.js';
import { SdkHlAccountExecutor } from './hl/operator.js';
import { SdkPrivyWalletProvider } from './privy/provider.js';
import { AccountService } from './services/account-service.js';

async function main(): Promise<void> {
  const config = loadAccountServiceConfig();
  const pool = createPgPool({ schema: 'account' });
  const repo = new PgAccountRepository(pool);
  const jwtManager = new JwtKeyManager({
    privateKeyPemPath: config.jwtPrivateKeyPemPath,
    privateKeyPemInline: config.jwtPrivateKeyPemInline,
    issuer: config.jwtIssuer,
    audience: config.jwtAudience,
    kid: config.jwtKid,
    expiresInSec: config.jwtExpiresInSec,
  });
  await jwtManager.init();

  const cipher = new AesGcmCipher(config.apiAgentEncryptionKey);
  const privyProvider = new SdkPrivyWalletProvider(config);
  const hlExecutor = new SdkHlAccountExecutor(privyProvider);
  const clickhouseRw = createClickHouseClient({ mode: 'rw' });
  let warnLog: (message: string, meta?: Record<string, unknown>) => void = (message, meta) => {
    console.warn(`[account-service][operation-logger] ${message}`, meta ?? {});
  };
  const accountService = new AccountService({
    config,
    repo,
    jwtManager,
    cipher,
    privyProvider,
    hlExecutor,
    onOperationLogWarn: (message, meta) => warnLog(message, meta),
    operationLogRecorder: (input) =>
      recordUserOperationLog(input, {
        clickhouse: clickhouseRw,
        onWarn: (message, meta) => warnLog(message, meta),
      }),
  });

  const app = await buildAccountServiceApp({
    config,
    jwtManager,
    accountService,
    healthCheck: async () => {
      const pg = await checkPgHealth(pool);
      return {
        postgres: pg,
        privy: {
          status: privyProvider.isConfigured() ? 'up' : 'degraded',
          detail: privyProvider.isConfigured()
            ? `appId=${maskSecret(config.privyAppId)}`
            : 'Privy 凭证未配置',
        },
      };
    },
  });
  warnLog = (message, meta) => app.log.warn(meta ?? {}, message);

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    app.log.info({ signal }, 'account-service 开始优雅退出');
    try {
      await app.close();
      await Promise.allSettled([pool.end(), clickhouseRw.close()]);
      app.log.info('account-service 已释放端口与数据库连接');
      process.exit(0);
    } catch (err) {
      app.log.error({ err }, 'account-service 优雅退出异常');
      process.exit(1);
    }
  };

  process.once('SIGINT', () => void shutdown('SIGINT'));
  process.once('SIGTERM', () => void shutdown('SIGTERM'));

  await app.listen({
    host: config.host,
    port: config.port,
  });
  app.log.info(
    {
      host: config.host,
      port: config.port,
      network: config.defaultNetwork,
      jwtKeySource: jwtManager.getKeySource(),
      privyConfigured: privyProvider.isConfigured(),
    },
    'account-service 启动完成',
  );
}

main().catch((err) => {
  console.error('account-service 启动失败:', err instanceof Error ? err.message : String(err));
  process.exit(1);
});
