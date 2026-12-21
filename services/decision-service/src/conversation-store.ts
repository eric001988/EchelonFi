import type { ModelConversationDto, ModelConversationQuery } from '@echelonfi/contracts';
import type { createClickHouseClient } from '@echelonfi/service-kit';

type ChClient = ReturnType<typeof createClickHouseClient>;

/**
 * 严格对应 ClickHouse echelonfi.model_decisions 全部 37 列的行结构
 */
export interface ModelDecisionChRow {
  decision_id: string;
  signal_id: string;
  user_id: string;
  subscription_id: string;
  network: string;
  mode: string;
  experiment_round_id: string;
  as_of_ms: number;
  trader_address: string;
  coin: string;
  asset_class: string;
  side: string;
  signal_action: string;
  risk_preference: string;
  model_name: string;
  assembler_version: string;
  questions_schema_version: string;
  matched_skill_ids: string[];
  skill_versions: string[];
  prompt_hash: string;
  features_v2_json: string;
  assembled_prompt_input: string;
  questions_json: string;
  model_status: string;
  latency_ms: number;
  raw_response_json: string;
  raw_answers_json: string;
  error_message: string;
  follow_probability: number | null;
  risk_score_1_to_5: number | null;
  raw_expected_multiplier: number | null;
  final_action: 'follow' | 'reduce' | 'skip';
  final_size_multiplier: number;
  is_boosted: 0 | 1;
  decision_basis: string;
  hard_veto_reasons: string[];
  created_at_ms: number;
}

export interface ModelConversationStore {
  insertConversation(row: ModelDecisionChRow): Promise<void>;
  listConversations(query: ModelConversationQuery): Promise<{
    items: ModelConversationDto[];
    total: number;
  }>;
}

function rowToConversationDto(raw: Record<string, unknown>): ModelConversationDto {
  const numOrNull = (v: unknown): number | null => {
    if (v === null || v === undefined || v === '') return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  };
  const strArr = (v: unknown): string[] =>
    Array.isArray(v) ? v.map((x) => String(x)) : [];
  const finalAction = String(raw.final_action ?? 'skip');
  const normalizedAction: 'follow' | 'reduce' | 'skip' =
    finalAction === 'follow' || finalAction === 'reduce' ? finalAction : 'skip';

  return {
    decisionId: String(raw.decision_id ?? ''),
    signalId: String(raw.signal_id ?? ''),
    userId: String(raw.user_id ?? ''),
    subscriptionId: String(raw.subscription_id ?? ''),
    network: String(raw.network ?? 'mainnet'),
    mode: String(raw.mode ?? 'live'),
    experimentRoundId: String(raw.experiment_round_id ?? ''),
    asOfMs: Number(raw.as_of_ms ?? 0),
    traderAddress: String(raw.trader_address ?? ''),
    coin: String(raw.coin ?? ''),
    assetClass: String(raw.asset_class ?? ''),
    side: String(raw.side ?? ''),
    signalAction: String(raw.signal_action ?? ''),
    riskPreference: String(raw.risk_preference ?? 'balanced'),
    modelName: String(raw.model_name ?? ''),
    assemblerVersion: String(raw.assembler_version ?? ''),
    questionsSchemaVersion: String(raw.questions_schema_version ?? ''),
    matchedSkillIds: strArr(raw.matched_skill_ids),
    skillVersions: strArr(raw.skill_versions),
    promptHash: String(raw.prompt_hash ?? ''),
    featuresV2Json: String(raw.features_v2_json ?? '{}'),
    assembledPromptInput: String(raw.assembled_prompt_input ?? ''),
    questionsJson: String(raw.questions_json ?? '[]'),
    modelStatus: String(raw.model_status ?? ''),
    latencyMs: Number(raw.latency_ms ?? 0),
    rawResponseJson: String(raw.raw_response_json ?? ''),
    rawAnswersJson: String(raw.raw_answers_json ?? '{}'),
    errorMessage: String(raw.error_message ?? ''),
    followProbability: numOrNull(raw.follow_probability),
    riskScore1To5: numOrNull(raw.risk_score_1_to_5),
    rawExpectedMultiplier: numOrNull(raw.raw_expected_multiplier),
    finalAction: normalizedAction,
    finalSizeMultiplier: Number(raw.final_size_multiplier ?? 0),
    isBoosted: Number(raw.is_boosted ?? 0) === 1,
    decisionBasis: String(raw.decision_basis ?? ''),
    hardVetoReasons: strArr(raw.hard_veto_reasons),
    createdAtMs: Number(raw.created_at_ms ?? 0),
  };
}

/**
 * ClickHouse echelonfi.model_decisions 完整对话记录仓库（37 列全部填实写入 + 多维查询）
 */
export class ClickHouseConversationStore implements ModelConversationStore {
  private readonly client: ChClient;

  constructor(client: ChClient) {
    this.client = client;
  }

  async insertConversation(row: ModelDecisionChRow): Promise<void> {
    const sanitized: ModelDecisionChRow = {
      ...row,
      risk_score_1_to_5:
        row.risk_score_1_to_5 === null
          ? null
          : Math.max(1, Math.min(5, Math.round(row.risk_score_1_to_5))),
      is_boosted: row.final_size_multiplier > 1 ? 1 : 0,
    };

    await this.client.insert({
      table: 'echelonfi.model_decisions',
      values: [sanitized],
      format: 'JSONEachRow',
    });
  }

  async listConversations(query: ModelConversationQuery): Promise<{
    items: ModelConversationDto[];
    total: number;
  }> {
    const conditions: string[] = [];
    const queryParams: Record<string, string | number> = {
      limit: query.limit,
      offset: query.offset,
    };

    if (query.decisionId) {
      conditions.push('decision_id = {decisionId:String}');
      queryParams.decisionId = query.decisionId;
    }
    if (query.signalId) {
      conditions.push('signal_id = {signalId:String}');
      queryParams.signalId = query.signalId;
    }
    if (query.userId) {
      conditions.push('user_id = {userId:String}');
      queryParams.userId = query.userId;
    }
    if (query.subscriptionId) {
      conditions.push('subscription_id = {subscriptionId:String}');
      queryParams.subscriptionId = query.subscriptionId;
    }
    if (query.mode) {
      conditions.push('mode = {mode:String}');
      queryParams.mode = query.mode;
    }
    if (query.coin) {
      conditions.push('coin = {coin:String}');
      queryParams.coin = query.coin.trim();
    }
    if (query.traderAddress) {
      conditions.push('trader_address = {traderAddress:String}');
      queryParams.traderAddress = query.traderAddress.trim().toLowerCase();
    }
    if (query.promptHash) {
      conditions.push('prompt_hash = {promptHash:String}');
      queryParams.promptHash = query.promptHash;
    }
    if (query.finalAction) {
      conditions.push('final_action = {finalAction:String}');
      queryParams.finalAction = query.finalAction;
    }
    if (query.assemblerVersion) {
      conditions.push('assembler_version = {assemblerVersion:String}');
      queryParams.assemblerVersion = query.assemblerVersion;
    }
    if (query.matchedSkillId) {
      conditions.push('has(matched_skill_ids, {matchedSkillId:String})');
      queryParams.matchedSkillId = query.matchedSkillId;
    }

    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

    const countRes = await this.client.query({
      query: `SELECT count() AS total FROM echelonfi.model_decisions ${where}`,
      query_params: queryParams,
      format: 'JSONEachRow',
    });
    const countRows = await countRes.json<{ total: string | number }>();
    const total = Number(countRows[0]?.total ?? 0);

    const rowsRes = await this.client.query({
      query: `
        SELECT
          decision_id, signal_id, user_id, subscription_id, network, mode,
          experiment_round_id, as_of_ms, trader_address, coin, asset_class, side,
          signal_action, risk_preference, model_name, assembler_version,
          questions_schema_version, matched_skill_ids, skill_versions, prompt_hash,
          features_v2_json, assembled_prompt_input, questions_json, model_status,
          latency_ms, raw_response_json, raw_answers_json, error_message,
          follow_probability, risk_score_1_to_5, raw_expected_multiplier,
          final_action, final_size_multiplier, is_boosted, decision_basis,
          hard_veto_reasons, created_at_ms
        FROM echelonfi.model_decisions
        ${where}
        ORDER BY as_of_ms DESC, created_at_ms DESC
        LIMIT {limit:UInt32} OFFSET {offset:UInt32}
      `,
      query_params: queryParams,
      format: 'JSONEachRow',
    });
    const rows = await rowsRes.json<Record<string, unknown>>();

    return {
      items: rows.map(rowToConversationDto),
      total,
    };
  }
}

/** 内存版完整对话记录存储（供单测零 CH 污染验证） */
export function createInMemoryConversationStore(): ModelConversationStore & {
  rows: ModelDecisionChRow[];
} {
  const rows: ModelDecisionChRow[] = [];
  return {
    rows,
    async insertConversation(row) {
      rows.push({ ...row });
    },
    async listConversations(query) {
      const filtered = rows
        .filter((r) => {
          if (query.decisionId && r.decision_id !== query.decisionId) return false;
          if (query.signalId && r.signal_id !== query.signalId) return false;
          if (query.userId && r.user_id !== query.userId) return false;
          if (query.subscriptionId && r.subscription_id !== query.subscriptionId) return false;
          if (query.mode && r.mode !== query.mode) return false;
          if (query.coin && r.coin !== query.coin.trim()) return false;
          if (query.traderAddress && r.trader_address !== query.traderAddress.toLowerCase()) {
            return false;
          }
          if (query.promptHash && r.prompt_hash !== query.promptHash) return false;
          if (query.finalAction && r.final_action !== query.finalAction) return false;
          if (query.assemblerVersion && r.assembler_version !== query.assemblerVersion) return false;
          if (query.matchedSkillId && !r.matched_skill_ids.includes(query.matchedSkillId)) return false;
          return true;
        })
        .sort((a, b) => b.as_of_ms - a.as_of_ms || b.created_at_ms - a.created_at_ms);
      const sliced = filtered.slice(query.offset, query.offset + query.limit);
      return {
        items: sliced.map((r) => rowToConversationDto(r as unknown as Record<string, unknown>)),
        total: filtered.length,
      };
    },
  };
}
