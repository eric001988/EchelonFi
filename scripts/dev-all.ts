import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execSync, spawn, type ChildProcess } from 'node:child_process';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { CONTRACT_VERSION, SERVICE_PORTS, type ServiceName } from '@echelonfi/contracts';
import { loadEnvFile, maskSecret } from '@echelonfi/service-kit';

const REPO_ROOT = '/Users/qwusr/Documents/EchelonFi';
const ENV_FILE = process.env.ENV_FILE ?? path.join(REPO_ROOT, 'env');
const LOG_DIR = path.join(REPO_ROOT, '.tmp-logs');
const DEV_BUILDER_FILE = path.join(REPO_ROOT, '.tmp-dev-builder.json');
const PROCESS_RECORD_FILE = '/Users/qwusr/.codex/process-records/echelonfi-0.0.1-dev.json';

interface BuilderKeyRecord {
  address: `0x${string}`;
  privateKey: `0x${string}`;
  internalServiceToken: string;
  createdAt: string;
}

interface ManagedProcess {
  name: string;
  port: number;
  command: string;
  logPath: string;
  child: ChildProcess;
  startedAt: string;
}

function ensureDevBuilderAndToken(): {
  builderAddress: `0x${string}`;
  internalServiceToken: string;
} {
  const envBuilder = process.env.HL_BUILDER_ADDRESS ?? process.env.BUILDER_ADDRESS;
  const envToken = process.env.INTERNAL_SERVICE_TOKEN;

  let stored: Partial<BuilderKeyRecord> = {};
  if (fs.existsSync(DEV_BUILDER_FILE)) {
    try {
      stored = JSON.parse(fs.readFileSync(DEV_BUILDER_FILE, 'utf8')) as Partial<BuilderKeyRecord>;
    } catch {
      stored = {};
    }
  }

  let builderAddress = envBuilder as `0x${string}` | undefined;
  let privateKey = stored.privateKey;
  if (!builderAddress) {
    if (stored.address && stored.privateKey) {
      builderAddress = stored.address;
    } else {
      privateKey = generatePrivateKey();
      builderAddress = privateKeyToAccount(privateKey).address.toLowerCase() as `0x${string}`;
    }
  }

  const internalServiceToken =
    envToken ?? stored.internalServiceToken ?? crypto.randomBytes(24).toString('hex');

  if (!envBuilder || !stored.address || !stored.internalServiceToken) {
    fs.writeFileSync(
      DEV_BUILDER_FILE,
      JSON.stringify(
        {
          address: builderAddress.toLowerCase(),
          privateKey: privateKey ?? stored.privateKey ?? '',
          internalServiceToken,
          createdAt: stored.createdAt ?? new Date().toISOString(),
        },
        null,
        2,
      ),
      { mode: 0o600 },
    );
  }

  return {
    builderAddress: builderAddress.toLowerCase() as `0x${string}`,
    internalServiceToken,
  };
}

function inspectDockerContainers(): Array<Record<string, unknown>> {
  try {
    const raw = execSync(
      'docker inspect echelonfi-postgres echelonfi-clickhouse echelonfi-redis --format "{{.Name}}|{{.Config.Image}}|{{.State.Pid}}|{{.State.StartedAt}}|{{.State.Status}}"',
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
    ).trim();
    return raw
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        const [name, image, pid, startedAt, status] = line.split('|');
        return {
          name: (name ?? '').replace(/^\//, ''),
          image,
          pid: Number(pid ?? 0),
          started_at: startedAt,
          status,
        };
      });
  } catch {
    return [];
  }
}

function writeProcessRecord(
  processes: ManagedProcess[],
  overallStatus: 'running' | 'stopped',
): void {
  const dir = path.dirname(PROCESS_RECORD_FILE);
  fs.mkdirSync(dir, { recursive: true });
  const record = {
    project: REPO_ROOT,
    purpose: 'EchelonFi 0.0.1 全栈开发环境（Docker 基础设施 + 7 微服务 + Web Panel）',
    command: 'yarn dev:all',
    status: overallStatus,
    retained: overallStatus === 'running',
    stop_command: '向 dev-all 主进程发送 SIGTERM 或 SIGINT 优雅关闭全部子进程',
    updated_at: new Date().toISOString(),
    containers: inspectDockerContainers(),
    processes: processes.map((p) => ({
      name: p.name,
      port: p.port,
      pid: p.child.pid ?? null,
      command: p.command,
      log_path: p.logPath,
      started_at: p.startedAt,
      exit_code: p.child.exitCode,
      status: p.child.exitCode === null && !p.child.killed ? 'running' : 'exited',
    })),
  };
  fs.writeFileSync(PROCESS_RECORD_FILE, JSON.stringify(record, null, 2));
}

async function waitForEndpoint(url: string, expectHealthContract: boolean, timeoutMs = 45_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastErr = 'unknown';

  while (Date.now() < deadline) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(2_500) });
      if (res.ok) {
        if (!expectHealthContract) {
          return;
        }
        const json = (await res.json()) as { contractVersion?: string; status?: string };
        if (json.contractVersion === CONTRACT_VERSION) {
          return;
        }
        lastErr = `contractVersion mismatch: ${String(json.contractVersion)}`;
      } else {
        lastErr = `HTTP ${res.status}`;
      }
    } catch (err) {
      lastErr = err instanceof Error ? err.message : String(err);
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`等待服务就绪超时 (${url}): ${lastErr}`);
}

async function main(): Promise<void> {
  loadEnvFile(ENV_FILE);
  fs.mkdirSync(LOG_DIR, { recursive: true });

  const { builderAddress, internalServiceToken } = ensureDevBuilderAndToken();
  const network = process.env.HL_NETWORK ?? 'testnet';
  const copyExecMode = process.env.COPY_ENGINE_EXECUTION_MODE ?? 'real_hl';

  const sharedEnv: NodeJS.ProcessEnv = {
    ...process.env,
    ENV_FILE,
    HL_NETWORK: network,
    NODE_ENV: process.env.NODE_ENV ?? 'development',
    INTERNAL_SERVICE_TOKEN: internalServiceToken,
    HL_BUILDER_ADDRESS: builderAddress,
    BUILDER_ADDRESS: builderAddress,
    COPY_ENGINE_EXECUTION_MODE: copyExecMode,
    INGEST_SERVICE_URL: `http://127.0.0.1:${SERVICE_PORTS.ingest}`,
    ACCOUNT_SERVICE_URL: `http://127.0.0.1:${SERVICE_PORTS.account}`,
    WHALE_RADAR_URL: `http://127.0.0.1:${SERVICE_PORTS.whaleRadar}`,
    INTEL_SERVICE_URL: `http://127.0.0.1:${SERVICE_PORTS.intel}`,
    DECISION_SERVICE_URL: `http://127.0.0.1:${SERVICE_PORTS.decision}`,
    COPY_ENGINE_URL: `http://127.0.0.1:${SERVICE_PORTS.copyEngine}`,
    AI_RESEARCH_URL: `http://127.0.0.1:${SERVICE_PORTS.aiResearch}`,
  };

  console.log(
    `[dev-all] 启动全栈服务 | network=${network} | copyMode=${copyExecMode} | builder=${builderAddress} | internalToken=${maskSecret(internalServiceToken)}`,
  );

  const specs: Array<{
    name: string;
    serviceKey: ServiceName;
    port: number;
    cmd: string;
    args: string[];
    cwd: string;
    isPanel?: boolean;
  }> = [
    {
      name: 'ingest-service',
      serviceKey: 'ingest',
      port: SERVICE_PORTS.ingest,
      cmd: 'node',
      args: ['services/ingest-service/dist/index.js'],
      cwd: REPO_ROOT,
    },
    {
      name: 'account-service',
      serviceKey: 'account',
      port: SERVICE_PORTS.account,
      cmd: 'node',
      args: ['services/account-service/dist/index.js'],
      cwd: REPO_ROOT,
    },
    {
      name: 'whale-radar-service',
      serviceKey: 'whaleRadar',
      port: SERVICE_PORTS.whaleRadar,
      cmd: 'node',
      args: ['services/whale-radar-service/dist/index.js'],
      cwd: REPO_ROOT,
    },
    {
      name: 'intel-service',
      serviceKey: 'intel',
      port: SERVICE_PORTS.intel,
      cmd: 'node',
      args: ['services/intel-service/dist/index.js'],
      cwd: REPO_ROOT,
    },
    {
      name: 'decision-service',
      serviceKey: 'decision',
      port: SERVICE_PORTS.decision,
      cmd: 'node',
      args: ['services/decision-service/dist/index.js'],
      cwd: REPO_ROOT,
    },
    {
      name: 'copy-engine-service',
      serviceKey: 'copyEngine',
      port: SERVICE_PORTS.copyEngine,
      cmd: 'node',
      args: ['services/copy-engine-service/dist/index.js'],
      cwd: REPO_ROOT,
    },
    {
      name: 'ai-research-service',
      serviceKey: 'aiResearch',
      port: SERVICE_PORTS.aiResearch,
      cmd: 'node',
      args: ['services/ai-research-service/dist/index.js'],
      cwd: REPO_ROOT,
    },
    {
      name: 'web-panel',
      serviceKey: 'panel',
      port: SERVICE_PORTS.panel,
      cmd: 'yarn',
      args: ['--cwd', 'apps/panel', 'dev', '--host', '127.0.0.1', '--port', String(SERVICE_PORTS.panel)],
      cwd: REPO_ROOT,
      isPanel: true,
    },
  ];

  const managed: ManagedProcess[] = [];

  for (const spec of specs) {
    const logPath = path.join(LOG_DIR, `${spec.name}.log`);
    const outFd = fs.openSync(logPath, 'a');
    const child = spawn(spec.cmd, spec.args, {
      cwd: spec.cwd,
      env: sharedEnv,
      stdio: ['ignore', outFd, outFd],
    });
    fs.closeSync(outFd);

    managed.push({
      name: spec.name,
      port: spec.port,
      command: `${spec.cmd} ${spec.args.join(' ')}`,
      logPath,
      child,
      startedAt: new Date().toISOString(),
    });
  }

  let shuttingDown = false;
  const shutdownAll = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`\n[dev-all] 收到 ${signal}，正在优雅关闭全部 ${managed.length} 个子进程...`);

    for (const p of managed) {
      if (p.child.exitCode === null && !p.child.killed) {
        p.child.kill('SIGTERM');
      }
    }

    const deadline = Date.now() + 6_000;
    while (Date.now() < deadline) {
      if (managed.every((p) => p.child.exitCode !== null)) {
        break;
      }
      await new Promise((r) => setTimeout(r, 200));
    }

    for (const p of managed) {
      if (p.child.exitCode === null) {
        p.child.kill('SIGKILL');
      }
    }

    writeProcessRecord(managed, 'stopped');
    console.log('[dev-all] 全部子进程已退出，进程记录已更新。');
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdownAll('SIGINT'));
  process.on('SIGTERM', () => void shutdownAll('SIGTERM'));

  try {
    await Promise.all(
      specs.map((spec) =>
        waitForEndpoint(
          spec.isPanel
            ? `http://127.0.0.1:${spec.port}/`
            : `http://127.0.0.1:${spec.port}/health`,
          !spec.isPanel,
          45_000,
        ),
      ),
    );
  } catch (err) {
    console.error('[dev-all] 服务启动失败:', err instanceof Error ? err.message : String(err));
    await shutdownAll('STARTUP_FAILURE');
    return;
  }

  writeProcessRecord(managed, 'running');
  console.log('[dev-all] 全部 7 个微服务 + Web Panel (5180) 已就绪，进程记录已写入:', PROCESS_RECORD_FILE);
  for (const p of managed) {
    console.log(`  - ${p.name} (pid=${p.child.pid}, port=${p.port})`);
  }

  // 保持主进程常驻以托管子进程
  await new Promise<void>(() => {
    // 等待 SIGINT / SIGTERM
  });
}

main().catch((err) => {
  console.error('[dev-all] 异常退出:', err instanceof Error ? err.message : String(err));
  process.exit(1);
});
