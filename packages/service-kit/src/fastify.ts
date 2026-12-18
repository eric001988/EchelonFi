import Fastify, { type FastifyInstance } from 'fastify';
import cors from '@fastify/cors';
import { ZodError, type z } from 'zod';
import {
  CONTRACT_VERSION,
  type ApiErrorCode,
  type ApiErrorResponse,
  type DependencyHealth,
  type HealthResponse,
  type NetworkMode,
  type VersionResponse,
} from '@echelonfi/contracts';

/** 业务层可抛出的标准应用错误 */
export class AppError extends Error {
  public readonly code: ApiErrorCode;
  public readonly statusCode: number;
  public readonly details?: unknown;

  constructor(code: ApiErrorCode, message: string, statusCode = 400, details?: unknown) {
    super(message);
    this.name = 'AppError';
    this.code = code;
    this.statusCode = statusCode;
    this.details = details;
  }
}

export interface CreateServiceAppOptions {
  serviceName: string;
  version?: string;
  network?: NetworkMode;
  corsOrigin?: boolean | string | string[];
  logger?: boolean;
  /** 业务自定义依赖健康检查（返回各依赖状态） */
  healthCheck?: () => Promise<Record<string, DependencyHealth>>;
}

/** 入口参数 Zod 校验辅助函数 */
export function parseWithSchema<T extends z.ZodTypeAny>(schema: T, input: unknown): z.infer<T> {
  return schema.parse(input);
}

const PINO_REDACT_PATHS = [
  'req.headers.authorization',
  'req.headers.cookie',
  'req.headers["x-internal-token"]',
  '*.authorization',
  '*.privateKey',
  '*.encryptedPrivateKey',
  '*.signature',
  '*.explicitUserSignature',
  '*.customJwt',
  '*.secret',
  '*.apiKey',
  '*.password',
  '*.token',
];

/**
 * 构建标准化 Fastify 微服务实例（内置 CORS、日志脱敏、Zod 错误映射、/health 与 /version）
 */
export async function createServiceApp(
  options: CreateServiceAppOptions,
): Promise<FastifyInstance> {
  const app = Fastify({
    logger:
      options.logger === false
        ? false
        : {
            redact: {
              paths: PINO_REDACT_PATHS,
              censor: '[REDACTED]',
            },
          },
  });

  await app.register(cors, {
    origin: options.corsOrigin ?? true,
    credentials: true,
  });

  app.setErrorHandler((error, request, reply) => {
    const timestamp = new Date().toISOString();

    if (error instanceof ZodError) {
      const payload: ApiErrorResponse = {
        error: {
          code: 'VALIDATION_ERROR',
          message: '请求参数校验失败',
          details: error.issues,
          requestId: request.id,
          timestamp,
        },
      };
      return reply.status(400).send(payload);
    }

    if (error instanceof AppError) {
      const payload: ApiErrorResponse = {
        error: {
          code: error.code,
          message: error.message,
          details: error.details,
          requestId: request.id,
          timestamp,
        },
      };
      return reply.status(error.statusCode).send(payload);
    }

    const statusCode =
      typeof (error as { statusCode?: unknown }).statusCode === 'number'
        ? ((error as { statusCode: number }).statusCode ?? 500)
        : 500;
    const code: ApiErrorCode = statusCode === 400 ? 'VALIDATION_ERROR' : 'INTERNAL_ERROR';
    let message = '服务内部错误';
    if (statusCode >= 500) {
      request.log.error(error, 'unhandled service error');
    } else if (error instanceof Error) {
      message = error.message;
    }

    const payload: ApiErrorResponse = {
      error: {
        code,
        message,
        requestId: request.id,
        timestamp,
      },
    };
    return reply.status(statusCode).send(payload);
  });

  const serviceVersion = options.version ?? '0.0.1';

  app.get('/health', async (_request, reply) => {
    const dependencies = options.healthCheck ? await options.healthCheck() : undefined;
    let status: HealthResponse['status'] = 'ok';

    if (dependencies) {
      const values = Object.values(dependencies);
      if (values.length > 0 && values.every((d) => d.status === 'down')) {
        status = 'error';
      } else if (values.some((d) => d.status === 'down' || d.status === 'degraded')) {
        status = 'degraded';
      }
    }

    const body: HealthResponse = {
      status,
      service: options.serviceName,
      version: serviceVersion,
      contractVersion: CONTRACT_VERSION,
      uptimeSec: Math.floor(process.uptime()),
      timestamp: new Date().toISOString(),
      ...(dependencies ? { dependencies } : {}),
    };

    return reply.status(status === 'error' ? 503 : 200).send(body);
  });

  app.get('/version', async () => {
    const body: VersionResponse = {
      service: options.serviceName,
      version: serviceVersion,
      contractVersion: CONTRACT_VERSION,
      nodeVersion: process.version,
      ...(options.network ? { network: options.network } : {}),
    };
    return body;
  });

  return app;
}
