import test from 'node:test';
import assert from 'node:assert/strict';
import app from '../src/index';
import logic from '../../logic/index';
import {
  buildPerspectiveBatch,
  MAX_PERSPECTIVE_BATCH_BYTES,
  MAX_PERSPECTIVE_BATCH_ROLES,
  PerspectiveBatchError,
} from '../src/perspective-batch';
import type { GameLogic, GameState, PerspectiveContext, RolePerspective } from '@nexusgame/game-sdk';

const baseCtx: PerspectiveContext = { timers: [], now_ms: 24000 };

async function postJson(path: string, body: unknown, raw?: string) {
  const request = new Request(`http://worker.test${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: raw ?? JSON.stringify(body),
  });
  const response = await app.fetch(request, {} as any);
  const text = await response.text();
  return { status: response.status, contentType: response.headers.get('content-type') ?? '', text, json: text ? JSON.parse(text) : null };
}

function templateState() {
  return {
    order: ['player_1', 'player_2'],
    currentRole: 'player_1',
    turn: 3,
  };
}

test('GET /metadata declares perspectiveBatch: 1', async () => {
  const response = await app.fetch(new Request('http://worker.test/metadata'), {} as any);
  assert.equal(response.status, 200);
  const metadata = await response.json() as any;
  assert.equal(metadata.perspectiveBatch, 1);
  assert.equal(metadata.id, 'template');
  assert.equal(metadata.ui.url, 'http://worker.test/game-ui.html');
});

test('/perspectives keeps deduplicated request order including null spectator and matches /perspective', async () => {
  const state = templateState();
  const roleIds = ['player_2', null, 'player_1', 'player_2', null];
  const batch = await postJson('/perspectives', { state, roleIds, ctx: baseCtx });
  assert.equal(batch.status, 200);
  assert.match(batch.contentType, /application\/json/);
  assert.deepEqual(
    batch.json.perspectives.map((entry: any) => entry.roleId),
    ['player_2', null, 'player_1'],
  );

  for (const entry of batch.json.perspectives) {
    const single = await postJson('/perspective', { state, roleId: entry.roleId, ctx: baseCtx });
    assert.equal(single.status, 200);
    assert.deepEqual(entry.perspective, single.json);
    assert.equal(entry.perspective.current_state.turn, 3);
    assert.equal(entry.perspective.your_role.identity, entry.roleId === null ? 'Spectator' : entry.roleId);
  }
});

test('/perspectives accepts up to 32 unique roles and rejects more', async () => {
  const state = templateState();
  const roles32 = Array.from({ length: 31 }, (_, i) => `role_${i}`).concat([null as any]);
  const ok = await postJson('/perspectives', { state, roleIds: roles32, ctx: baseCtx });
  assert.equal(ok.status, 200);
  assert.equal(ok.json.perspectives.length, MAX_PERSPECTIVE_BATCH_ROLES);
  assert.equal(ok.json.perspectives[31].roleId, null);

  const roles33WithDup = [...roles32, 'role_0'];
  const deduped = await postJson('/perspectives', { state, roleIds: roles33WithDup, ctx: baseCtx });
  assert.equal(deduped.status, 200);
  assert.equal(deduped.json.perspectives.length, MAX_PERSPECTIVE_BATCH_ROLES);

  const roles33 = [...roles32, 'role_extra'];
  const tooMany = await postJson('/perspectives', { state, roleIds: roles33, ctx: baseCtx });
  assert.equal(tooMany.status, 400);
  assert.match(tooMany.json.error, /32/);
});

test('/perspectives validates request shape', async () => {
  const state = templateState();
  assert.equal((await postJson('/perspectives', { state, roleIds: 'player_1', ctx: baseCtx })).status, 400);
  assert.equal((await postJson('/perspectives', { state, roleIds: ['player_1', 7], ctx: baseCtx })).status, 400);
  assert.equal((await postJson('/perspectives', { roleIds: [], ctx: baseCtx })).status, 400);
  assert.equal((await postJson('/perspectives', null, '{bad json')).status, 400);

  const empty = await postJson('/perspectives', { state, roleIds: [], ctx: baseCtx });
  assert.equal(empty.status, 200);
  assert.deepEqual(empty.json, { perspectives: [] });
});

test('/perspectives returns 413 when the response exceeds 2 MiB', async () => {
  const state = { ...templateState(), padding: 'x'.repeat(MAX_PERSPECTIVE_BATCH_BYTES + 1024) };
  const result = await postJson('/perspectives', { state, roleIds: ['player_1', 'player_2'], ctx: baseCtx });
  assert.equal(result.status, 413);
  assert.match(result.json.error, /2097152/);
});

test('branch isolation: each role gets independent state and ctx clones', () => {
  const originalState: any = { label: 'original', seen: [] as string[] };
  const originalCtx: PerspectiveContext = { timers: [], now_ms: 100 };
  const capturedStates: any[] = [];
  const capturedCtx: PerspectiveContext[] = [];
  const shared = { viewers: [] as string[], nested: { count: 0 } };

  const customLogic: GameLogic<any> = {
    getMetadata: () => throwNotUsed(),
    initState: () => throwNotUsed(),
    apply: () => throwNotUsed(),
    getTurnState: () => throwNotUsed(),
    toRolePerspective(state: any, roleId: string | null, ctx: PerspectiveContext): RolePerspective<any> {
      capturedStates.push(state);
      capturedCtx.push(ctx);
      state.seen.push(String(roleId));
      state.label = `mutated-by-${String(roleId)}`;
      ctx.now_ms += 1;
      shared.viewers.push(String(roleId));
      shared.nested.count += 1;
      return {
        current_state: {
          viewer: roleId,
          state,
          sharedViewers: shared.viewers,
          sharedCount: shared.nested.count,
          nowMs: ctx.now_ms,
        },
        your_role: { identity: String(roleId) },
      };
    },
  };

  const payload = buildPerspectiveBatch(customLogic, originalState, ['a', null, 'b'], originalCtx);
  const parsed = JSON.parse(payload);

  assert.deepEqual(originalState, { label: 'original', seen: [] });
  assert.equal(originalCtx.now_ms, 100);
  assert.equal(capturedStates.length, 3);
  assert.equal(new Set(capturedStates).size, 3);
  assert.equal(new Set(capturedCtx).size, 3);
  assert.deepEqual(parsed.perspectives.map((e: any) => e.perspective.current_state.viewer), ['a', null, 'b']);
  assert.deepEqual(parsed.perspectives[0].perspective.current_state.state, { label: 'mutated-by-a', seen: ['a'] });
  assert.deepEqual(parsed.perspectives[1].perspective.current_state.state, { label: 'mutated-by-null', seen: ['null'] });
  assert.deepEqual(parsed.perspectives[2].perspective.current_state.state, { label: 'mutated-by-b', seen: ['b'] });
  // Even an object shared by the logic is serialized per role, so earlier entries stay unchanged.
  assert.deepEqual(parsed.perspectives[0].perspective.current_state.sharedViewers, ['a']);
  assert.deepEqual(parsed.perspectives[1].perspective.current_state.sharedViewers, ['a', 'null']);
  assert.deepEqual(parsed.perspectives[2].perspective.current_state.sharedViewers, ['a', 'null', 'b']);
  assert.deepEqual(parsed.perspectives.map((e: any) => e.perspective.current_state.sharedCount), [1, 2, 3]);
  assert.deepEqual(parsed.perspectives.map((e: any) => e.perspective.current_state.nowMs), [101, 101, 101]);
});

test('isolation falls back to JSON cloning without structuredClone', () => {
  const saved = globalThis.structuredClone;
  try {
    (globalThis as any).structuredClone = undefined;
    const calls: any[] = [];
    const customLogic: GameLogic<any> = {
      getMetadata: () => throwNotUsed(),
      initState: () => throwNotUsed(),
      apply: () => throwNotUsed(),
      getTurnState: () => throwNotUsed(),
      toRolePerspective(state: any, roleId: string | null): RolePerspective<any> {
        calls.push(state);
        state.seen.push(String(roleId));
        return { current_state: state, your_role: { identity: String(roleId) } };
      },
    };
    const payload = buildPerspectiveBatch(customLogic, { seen: [] }, ['x', 'y'], baseCtx);
    const parsed = JSON.parse(payload);
    assert.equal(new Set(calls).size, 2);
    assert.deepEqual(parsed.perspectives[0].perspective.current_state.seen, ['x']);
    assert.deepEqual(parsed.perspectives[1].perspective.current_state.seen, ['y']);
  } finally {
    globalThis.structuredClone = saved;
  }
});

test('413 is raised while streaming entries and stops before remaining roles', () => {
  const pad = 'x'.repeat(1024 * 1024);
  const calls: string[] = [];
  const customLogic: GameLogic<any> = {
    getMetadata: () => throwNotUsed(),
    initState: () => throwNotUsed(),
    apply: () => throwNotUsed(),
    getTurnState: () => throwNotUsed(),
    toRolePerspective(_state: any, roleId: string | null): RolePerspective<any> {
      calls.push(String(roleId));
      return { current_state: { pad }, your_role: { identity: String(roleId) } };
    },
  };

  assert.throws(
    () => buildPerspectiveBatch(customLogic, {}, ['r1', 'r2', 'r3', 'r4'], baseCtx),
    (error: unknown) => error instanceof PerspectiveBatchError && error.status === 413,
  );
  assert.deepEqual(calls, ['r1', 'r2']);
});

test('size limit counts UTF-8 bytes, not code units', () => {
  const pad = '中'.repeat(Math.floor(MAX_PERSPECTIVE_BATCH_BYTES / 3));
  const customLogic: GameLogic<any> = {
    getMetadata: () => throwNotUsed(),
    initState: () => throwNotUsed(),
    apply: () => throwNotUsed(),
    getTurnState: () => throwNotUsed(),
    toRolePerspective(_state: any, roleId: string | null): RolePerspective<any> {
      return { current_state: { pad }, your_role: { identity: String(roleId) } };
    },
  };
  assert.throws(
    () => buildPerspectiveBatch(customLogic, {}, ['r1'], baseCtx),
    (error: unknown) => error instanceof PerspectiveBatchError && error.status === 413,
  );
});

test('single-role /perspective and /metadata stay compatible', async () => {
  const state = templateState();
  const single = await postJson('/perspective', { state, roleId: 'player_1', ctx: baseCtx });
  assert.equal(single.status, 200);
  assert.equal(single.json.your_role.identity, 'player_1');
  const spectator = await postJson('/perspective', { state, roleId: null, ctx: baseCtx });
  assert.equal(spectator.status, 200);
  assert.equal(spectator.json.your_role.identity, 'Spectator');
});

function throwNotUsed(): never {
  throw new Error('not used in this test');
}


test('SDK preview routes migrate profiles and settle per role', async () => {
  const hooks = logic as GameLogic<ReturnType<typeof templateState>>;
  const profile = { schemaVersion: 1, data: { pond: true } };
  const body = { profile, targetVersion: 2 };
  assert.equal((await postJson('/migrate-profile', body)).status, 400);
  try {
    hooks.migrateProfile = (input, version) => ({ ...input, schemaVersion: version });
    hooks.getSettlement = (_state, _outcome, role) => ({ title: role });
    const migrated = await postJson('/migrate-profile', body);
    assert.deepEqual(migrated.json, { profile: { ...profile, schemaVersion: 2 } });
    const settled = await postJson('/settlement', {
      state: templateState(), outcome: {}, roleIds: ['a', 'b'],
    });
    assert.deepEqual(settled.json, { settlements: { a: { title: 'a' }, b: { title: 'b' } } });
  } finally {
    delete hooks.migrateProfile;
    delete hooks.getSettlement;
  }
});
