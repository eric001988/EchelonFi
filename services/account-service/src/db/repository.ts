import type { Pool } from 'pg';
import type {
  AccountDto,
  ApiAgentDto,
  EvmAddress,
  NetworkMode,
  TransferDto,
  UserDto,
} from '@echelonfi/contracts';

function normalizeAddress(address: string): EvmAddress {
  return address.trim().toLowerCase() as `0x${string}`;
}

export interface StoredApiAgentRecord {
  dto: ApiAgentDto;
  encryptedPrivateKey: string;
}

export interface CreateAccountInput {
  userId: string;
  accountType: 'funding' | 'copy';
  address: EvmAddress;
  privyWalletId: string | null;
  derivationIndex: number;
  network: NetworkMode;
}

export interface ReplaceActiveAgentInput {
  accountId: string;
  agentAddress: EvmAddress;
  agentName: string;
  encryptedPrivateKey: string;
  validUntil: Date;
}

export interface CreateTransferInput {
  userId: string;
  transferType: 'deposit' | 'internal_transfer' | 'withdraw';
  fromAddress: EvmAddress;
  toAddress: EvmAddress;
  amountUsdc: string;
  network: NetworkMode;
  status: 'pending' | 'submitted' | 'confirmed' | 'failed';
  txHash?: string | null;
  errorMessage?: string | null;
}

export interface AccountRepository {
  upsertUserByLoginAddress(loginAddress: EvmAddress): Promise<UserDto>;
  findUserById(userId: string): Promise<UserDto | null>;
  setUserPrivyId(userId: string, privyUserId: string): Promise<UserDto>;

  insertSiweNonce(params: {
    nonce: string;
    address: EvmAddress;
    chainId: number;
    expiresAt: Date;
  }): Promise<void>;
  consumeSiweNonce(params: {
    nonce: string;
    address: EvmAddress;
    chainId: number;
  }): Promise<boolean>;
  claimReplayGuard(params: {
    key: string;
    address: EvmAddress;
    expiresAt: Date;
  }): Promise<boolean>;

  findFundingAccount(userId: string, network: NetworkMode): Promise<AccountDto | null>;
  findAccountById(accountId: string): Promise<AccountDto | null>;
  listUserAccounts(userId: string, network?: NetworkMode): Promise<AccountDto[]>;
  countCopyAccounts(userId: string, network: NetworkMode): Promise<number>;
  getNextCopyDerivationIndex(userId: string, network: NetworkMode): Promise<number>;
  createAccount(input: CreateAccountInput): Promise<AccountDto>;

  listActiveAgentsByAccountIds(accountIds: string[]): Promise<ApiAgentDto[]>;
  findActiveAgentByAccountId(accountId: string): Promise<StoredApiAgentRecord | null>;
  replaceActiveAgent(input: ReplaceActiveAgentInput): Promise<ApiAgentDto>;

  createTransfer(input: CreateTransferInput): Promise<TransferDto>;
  updateTransferStatus(
    transferId: string,
    update: {
      status: 'pending' | 'submitted' | 'confirmed' | 'failed';
      txHash?: string | null;
      errorMessage?: string | null;
    },
  ): Promise<TransferDto>;
  listTransfersByUser(params: {
    userId: string;
    network?: NetworkMode;
    transferType?: 'deposit' | 'internal_transfer' | 'withdraw';
    limit: number;
    offset: number;
  }): Promise<{ transfers: TransferDto[]; total: number }>;
}

interface UserRow {
  id: string;
  login_address: string;
  privy_user_id: string | null;
  created_at: Date;
}

interface AccountRow {
  id: string;
  user_id: string;
  account_type: 'funding' | 'copy';
  address: string;
  privy_wallet_id: string | null;
  derivation_index: number;
  network: NetworkMode;
  created_at: Date;
}

interface ApiAgentRow {
  id: string;
  account_id: string;
  agent_address: string;
  agent_name: string;
  encrypted_private_key: string;
  valid_until: Date;
  status: 'active' | 'rotating' | 'revoked' | 'expired';
  created_at: Date;
}

interface TransferRow {
  id: string;
  user_id: string;
  transfer_type: 'deposit' | 'internal_transfer' | 'withdraw';
  from_address: string;
  to_address: string;
  amount_usdc: string;
  network: NetworkMode;
  status: 'pending' | 'submitted' | 'confirmed' | 'failed';
  tx_hash: string | null;
  created_at: Date;
}

function mapUserRow(row: UserRow): UserDto {
  return {
    id: row.id,
    loginAddress: normalizeAddress(row.login_address),
    privyUserId: row.privy_user_id,
    createdAt: row.created_at.toISOString(),
  };
}

function mapAccountRow(row: AccountRow): AccountDto {
  return {
    id: row.id,
    userId: row.user_id,
    accountType: row.account_type,
    address: normalizeAddress(row.address),
    privyWalletId: row.privy_wallet_id,
    derivationIndex: row.derivation_index,
    network: row.network,
    createdAt: row.created_at.toISOString(),
  };
}

function mapApiAgentRow(row: ApiAgentRow): ApiAgentDto {
  return {
    id: row.id,
    accountId: row.account_id,
    agentAddress: normalizeAddress(row.agent_address),
    agentName: row.agent_name,
    validUntil: row.valid_until.toISOString(),
    status: row.status,
    createdAt: row.created_at.toISOString(),
  };
}

function mapTransferRow(row: TransferRow): TransferDto {
  return {
    id: row.id,
    userId: row.user_id,
    transferType: row.transfer_type,
    fromAddress: normalizeAddress(row.from_address),
    toAddress: normalizeAddress(row.to_address),
    amountUsdc: row.amount_usdc,
    network: row.network,
    status: row.status,
    txHash: row.tx_hash,
    createdAt: row.created_at.toISOString(),
  };
}

/**
 * PostgreSQL account schema 仓储实现（严格隔离，仅访问 account.* 5 张表）
 */
export class PgAccountRepository implements AccountRepository {
  private readonly pool: Pool;

  constructor(pool: Pool) {
    this.pool = pool;
  }

  async upsertUserByLoginAddress(loginAddress: EvmAddress): Promise<UserDto> {
    const normalized = normalizeAddress(loginAddress);
    const result = await this.pool.query<UserRow>(
      `INSERT INTO account.users (login_address)
       VALUES ($1)
       ON CONFLICT (login_address)
       DO UPDATE SET updated_at = NOW()
       RETURNING id, login_address, privy_user_id, created_at`,
      [normalized],
    );
    return mapUserRow(result.rows[0]!);
  }

  async findUserById(userId: string): Promise<UserDto | null> {
    const result = await this.pool.query<UserRow>(
      `SELECT id, login_address, privy_user_id, created_at
       FROM account.users
       WHERE id = $1`,
      [userId],
    );
    const row = result.rows[0];
    return row ? mapUserRow(row) : null;
  }

  async setUserPrivyId(userId: string, privyUserId: string): Promise<UserDto> {
    const result = await this.pool.query<UserRow>(
      `UPDATE account.users
       SET privy_user_id = $2, updated_at = NOW()
       WHERE id = $1
       RETURNING id, login_address, privy_user_id, created_at`,
      [userId, privyUserId],
    );
    const row = result.rows[0];
    if (!row) {
      throw new Error(`未找到用户: ${userId}`);
    }
    return mapUserRow(row);
  }

  async insertSiweNonce(params: {
    nonce: string;
    address: EvmAddress;
    chainId: number;
    expiresAt: Date;
  }): Promise<void> {
    await this.pool.query(
      `INSERT INTO account.siwe_nonces (nonce, address, chain_id, expires_at)
       VALUES ($1, $2, $3, $4)`,
      [params.nonce, normalizeAddress(params.address), params.chainId, params.expiresAt],
    );
  }

  async consumeSiweNonce(params: {
    nonce: string;
    address: EvmAddress;
    chainId: number;
  }): Promise<boolean> {
    const result = await this.pool.query<{ nonce: string }>(
      `UPDATE account.siwe_nonces
       SET consumed_at = NOW()
       WHERE nonce = $1
         AND lower(address) = lower($2)
         AND chain_id = $3
         AND consumed_at IS NULL
         AND expires_at > NOW()
       RETURNING nonce`,
      [params.nonce, params.address, params.chainId],
    );
    return (result.rowCount ?? 0) > 0;
  }

  async claimReplayGuard(params: {
    key: string;
    address: EvmAddress;
    expiresAt: Date;
  }): Promise<boolean> {
    const result = await this.pool.query<{ nonce: string }>(
      `INSERT INTO account.siwe_nonces (nonce, address, chain_id, expires_at, consumed_at)
       VALUES ($1, $2, 0, $3, NOW())
       ON CONFLICT (nonce) DO NOTHING
       RETURNING nonce`,
      [params.key, normalizeAddress(params.address), params.expiresAt],
    );
    return (result.rowCount ?? 0) > 0;
  }

  async findFundingAccount(userId: string, network: NetworkMode): Promise<AccountDto | null> {
    const result = await this.pool.query<AccountRow>(
      `SELECT id, user_id, account_type, address, privy_wallet_id, derivation_index, network, created_at
       FROM account.accounts
       WHERE user_id = $1 AND account_type = 'funding' AND network = $2
       LIMIT 1`,
      [userId, network],
    );
    const row = result.rows[0];
    return row ? mapAccountRow(row) : null;
  }

  async findAccountById(accountId: string): Promise<AccountDto | null> {
    const result = await this.pool.query<AccountRow>(
      `SELECT id, user_id, account_type, address, privy_wallet_id, derivation_index, network, created_at
       FROM account.accounts
       WHERE id = $1`,
      [accountId],
    );
    const row = result.rows[0];
    return row ? mapAccountRow(row) : null;
  }

  async listUserAccounts(userId: string, network?: NetworkMode): Promise<AccountDto[]> {
    const result = network
      ? await this.pool.query<AccountRow>(
          `SELECT id, user_id, account_type, address, privy_wallet_id, derivation_index, network, created_at
           FROM account.accounts
           WHERE user_id = $1 AND network = $2
           ORDER BY account_type ASC, derivation_index ASC, created_at ASC`,
          [userId, network],
        )
      : await this.pool.query<AccountRow>(
          `SELECT id, user_id, account_type, address, privy_wallet_id, derivation_index, network, created_at
           FROM account.accounts
           WHERE user_id = $1
           ORDER BY network ASC, account_type ASC, derivation_index ASC, created_at ASC`,
          [userId],
        );
    return result.rows.map(mapAccountRow);
  }

  async countCopyAccounts(userId: string, network: NetworkMode): Promise<number> {
    const result = await this.pool.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count
       FROM account.accounts
       WHERE user_id = $1 AND account_type = 'copy' AND network = $2`,
      [userId, network],
    );
    return Number(result.rows[0]?.count ?? 0);
  }

  async getNextCopyDerivationIndex(userId: string, network: NetworkMode): Promise<number> {
    const result = await this.pool.query<{ max_idx: number | null }>(
      `SELECT MAX(derivation_index) AS max_idx
       FROM account.accounts
       WHERE user_id = $1 AND account_type = 'copy' AND network = $2`,
      [userId, network],
    );
    const currentMax = result.rows[0]?.max_idx;
    return currentMax === null || currentMax === undefined ? 1 : currentMax + 1;
  }

  async createAccount(input: CreateAccountInput): Promise<AccountDto> {
    const result = await this.pool.query<AccountRow>(
      `INSERT INTO account.accounts (
         user_id, account_type, address, privy_wallet_id, derivation_index, network
       )
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING id, user_id, account_type, address, privy_wallet_id, derivation_index, network, created_at`,
      [
        input.userId,
        input.accountType,
        normalizeAddress(input.address),
        input.privyWalletId,
        input.derivationIndex,
        input.network,
      ],
    );
    return mapAccountRow(result.rows[0]!);
  }

  async listActiveAgentsByAccountIds(accountIds: string[]): Promise<ApiAgentDto[]> {
    if (accountIds.length === 0) {
      return [];
    }
    const result = await this.pool.query<ApiAgentRow>(
      `SELECT id, account_id, agent_address, agent_name, encrypted_private_key, valid_until, status, created_at
       FROM account.api_agents
       WHERE account_id = ANY($1::uuid[])
         AND status = 'active'
         AND valid_until > NOW()
       ORDER BY created_at DESC`,
      [accountIds],
    );
    return result.rows.map(mapApiAgentRow);
  }

  async findActiveAgentByAccountId(accountId: string): Promise<StoredApiAgentRecord | null> {
    const result = await this.pool.query<ApiAgentRow>(
      `SELECT id, account_id, agent_address, agent_name, encrypted_private_key, valid_until, status, created_at
       FROM account.api_agents
       WHERE account_id = $1
         AND status = 'active'
         AND valid_until > NOW()
       ORDER BY created_at DESC
       LIMIT 1`,
      [accountId],
    );
    const row = result.rows[0];
    if (!row) return null;
    return {
      dto: mapApiAgentRow(row),
      encryptedPrivateKey: row.encrypted_private_key,
    };
  }

  async replaceActiveAgent(input: ReplaceActiveAgentInput): Promise<ApiAgentDto> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `UPDATE account.api_agents
         SET status = 'revoked', updated_at = NOW()
         WHERE account_id = $1 AND status = 'active'`,
        [input.accountId],
      );
      const inserted = await client.query<ApiAgentRow>(
        `INSERT INTO account.api_agents (
           account_id, agent_address, agent_name, encrypted_private_key, valid_until, status
         )
         VALUES ($1, $2, $3, $4, $5, 'active')
         RETURNING id, account_id, agent_address, agent_name, encrypted_private_key, valid_until, status, created_at`,
        [
          input.accountId,
          normalizeAddress(input.agentAddress),
          input.agentName,
          input.encryptedPrivateKey,
          input.validUntil,
        ],
      );
      await client.query('COMMIT');
      return mapApiAgentRow(inserted.rows[0]!);
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async createTransfer(input: CreateTransferInput): Promise<TransferDto> {
    const result = await this.pool.query<TransferRow>(
      `INSERT INTO account.transfers (
         user_id, transfer_type, from_address, to_address, amount_usdc, network, status, tx_hash, error_message
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       RETURNING id, user_id, transfer_type, from_address, to_address, amount_usdc, network, status, tx_hash, created_at`,
      [
        input.userId,
        input.transferType,
        normalizeAddress(input.fromAddress),
        normalizeAddress(input.toAddress),
        input.amountUsdc,
        input.network,
        input.status,
        input.txHash ?? null,
        input.errorMessage ?? null,
      ],
    );
    return mapTransferRow(result.rows[0]!);
  }

  async updateTransferStatus(
    transferId: string,
    update: {
      status: 'pending' | 'submitted' | 'confirmed' | 'failed';
      txHash?: string | null;
      errorMessage?: string | null;
    },
  ): Promise<TransferDto> {
    const result = await this.pool.query<TransferRow>(
      `UPDATE account.transfers
       SET status = $2,
           tx_hash = COALESCE($3, tx_hash),
           error_message = $4,
           updated_at = NOW()
       WHERE id = $1
       RETURNING id, user_id, transfer_type, from_address, to_address, amount_usdc, network, status, tx_hash, created_at`,
      [transferId, update.status, update.txHash ?? null, update.errorMessage ?? null],
    );
    const row = result.rows[0];
    if (!row) {
      throw new Error(`未找到资金流水记录: ${transferId}`);
    }
    return mapTransferRow(row);
  }

  async listTransfersByUser(params: {
    userId: string;
    network?: NetworkMode;
    transferType?: 'deposit' | 'internal_transfer' | 'withdraw';
    limit: number;
    offset: number;
  }): Promise<{ transfers: TransferDto[]; total: number }> {
    const conditions: string[] = ['user_id = $1'];
    const values: unknown[] = [params.userId];

    if (params.network) {
      values.push(params.network);
      conditions.push(`network = $${values.length}`);
    }
    if (params.transferType) {
      values.push(params.transferType);
      conditions.push(`transfer_type = $${values.length}`);
    }

    const whereClause = conditions.join(' AND ');
    const countRes = await this.pool.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM account.transfers WHERE ${whereClause}`,
      values,
    );

    values.push(params.limit, params.offset);
    const rowsRes = await this.pool.query<TransferRow>(
      `SELECT id, user_id, transfer_type, from_address, to_address, amount_usdc, network, status, tx_hash, created_at
       FROM account.transfers
       WHERE ${whereClause}
       ORDER BY created_at DESC
       LIMIT $${values.length - 1} OFFSET $${values.length}`,
      values,
    );

    return {
      transfers: rowsRes.rows.map(mapTransferRow),
      total: Number(countRes.rows[0]?.count ?? 0),
    };
  }
}
