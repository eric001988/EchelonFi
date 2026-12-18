import type { FastifyInstance } from 'fastify';
import type { DependencyHealth } from '@echelonfi/contracts';
import { createServiceApp } from '@echelonfi/service-kit';
import type { AccountServiceConfig } from './config.js';
import type { JwtKeyManager } from './crypto/jwt.js';
import { registerV1Routes } from './routes/v1.js';
import type { AccountService } from './services/account-service.js';

export interface BuildAccountAppOptions {
  config: AccountServiceConfig;
  jwtManager: JwtKeyManager;
  accountService: AccountService;
  logger?: boolean;
  healthCheck?: () => Promise<Record<string, DependencyHealth>>;
}

/**
 * 构建 account-service Fastify 应用实例
 */
export async function buildAccountServiceApp(
  options: BuildAccountAppOptions,
): Promise<FastifyInstance> {
  const app = await createServiceApp({
    serviceName: 'account-service',
    version: '0.0.1',
    network: options.config.defaultNetwork,
    logger: options.logger ?? true,
    healthCheck: options.healthCheck,
  });

  registerV1Routes(app, {
    config: options.config,
    jwtManager: options.jwtManager,
    accountService: options.accountService,
  });

  return app;
}
