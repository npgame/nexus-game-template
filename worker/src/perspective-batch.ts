import {
  handlePerspective,
  type GameLogic,
  type GameState,
  type PerspectiveContext,
  type RolePerspective,
} from '@nexusgame/game-sdk';

/** 单次批量视角请求最多处理的去重角色数（含 null 旁观者）。 */
export const MAX_PERSPECTIVE_BATCH_ROLES = 32;
/** 批量视角响应正文的最大字节数（UTF-8）。 */
export const MAX_PERSPECTIVE_BATCH_BYTES = 2 * 1024 * 1024;

export class PerspectiveBatchError extends Error {
  readonly status: 400 | 413;

  constructor(message: string, status: 400 | 413) {
    super(message);
    this.name = 'PerspectiveBatchError';
    this.status = status;
  }
}

function cloneIsolated<T>(value: T): T {
  if (typeof structuredClone === 'function') return structuredClone(value);
  return JSON.parse(JSON.stringify(value));
}

function normalizeRoleIds(input: unknown): Array<string | null> {
  if (!Array.isArray(input)) {
    throw new PerspectiveBatchError('roleIds 必须是数组', 400);
  }
  const seen = new Set<string | null>();
  const unique: Array<string | null> = [];
  for (const roleId of input) {
    if (roleId !== null && typeof roleId !== 'string') {
      throw new PerspectiveBatchError('roleIds 只能包含字符串或 null', 400);
    }
    if (seen.has(roleId)) continue;
    seen.add(roleId);
    unique.push(roleId);
    if (unique.length > MAX_PERSPECTIVE_BATCH_ROLES) {
      throw new PerspectiveBatchError(
        `roleIds 最多包含 ${MAX_PERSPECTIVE_BATCH_ROLES} 个去重角色`,
        400,
      );
    }
  }
  return unique;
}

/**
 * 构建批次视角响应正文。每个角色使用独立的 state / ctx 深拷贝调用 SDK 的
 * handlePerspective，并在生成后立即序列化为 JSON 字符串，避免逻辑代码共享
 * 可变对象导致视角串数据。响应逐条累加字节数，超过上限立即以 413 失败。
 */
export function buildPerspectiveBatch<TState extends GameState>(
  logic: GameLogic<TState>,
  state: TState,
  roleIds: unknown,
  ctx: PerspectiveContext,
): string {
  if (state === undefined) {
    throw new PerspectiveBatchError('缺少 state', 400);
  }
  const uniqueRoleIds = normalizeRoleIds(roleIds);
  const encoder = new TextEncoder();
  let totalBytes = encoder.encode('{"perspectives":[]}').length;
  const entries: string[] = [];

  for (const roleId of uniqueRoleIds) {
    const roleState = cloneIsolated(state);
    const roleCtx = cloneIsolated(ctx);
    const perspective: RolePerspective<TState> = handlePerspective(
      logic,
      roleState,
      roleId,
      roleCtx,
    );
    const perspectiveJson = JSON.stringify(perspective);
    if (perspectiveJson === undefined) {
      throw new PerspectiveBatchError('toRolePerspective 返回值无法序列化为 JSON', 400);
    }
    const entry = `{"roleId":${JSON.stringify(roleId)},"perspective":${perspectiveJson}}`;
    const entryBytes = encoder.encode(entry).length + (entries.length > 0 ? 1 : 0);
    if (totalBytes + entryBytes > MAX_PERSPECTIVE_BATCH_BYTES) {
      throw new PerspectiveBatchError(
        `批量视角响应超过 ${MAX_PERSPECTIVE_BATCH_BYTES} 字节`,
        413,
      );
    }
    entries.push(entry);
    totalBytes += entryBytes;
  }

  return `{"perspectives":[${entries.join(',')}]}`;
}
