import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { McpAuthContext, McpRole } from '../auth.js';
import { getTool } from './index.js';
import { ToolValidationError } from './types.js';

const POSEL_ID = '11111111-1111-4111-8111-111111111111';
const ADMIN_ID = '22222222-2222-4222-8222-222222222222';
const WORKER_ID = '33333333-3333-4333-8333-333333333333';
const OFFICE_ID = '44444444-4444-4444-8444-444444444444';

const profiles: Record<string, { id: string; role: string; office_id: string | null; is_active: boolean }> = {};
const updates: Array<{ id: string; values: Record<string, unknown> }> = [];

// Minimal stand-in for the service_role client: reads profiles/offices, records profile updates.
function fakeServiceClient() {
  return {
    from(table: string) {
      let pendingUpdate: Record<string, unknown> | null = null;
      let filterId: string | null = null;
      const builder = {
        select: () => builder,
        update: (values: Record<string, unknown>) => {
          pendingUpdate = values;
          return builder;
        },
        eq: (_column: string, value: string) => {
          filterId = value;
          return builder;
        },
        maybeSingle: async () => {
          if (table === 'offices') return { data: { id: filterId, is_active: true }, error: null };
          return { data: filterId ? (profiles[filterId] ?? null) : null, error: null };
        },
        single: async () => {
          if (pendingUpdate && filterId) {
            updates.push({ id: filterId, values: pendingUpdate });
            return { data: { ...profiles[filterId], ...pendingUpdate }, error: null };
          }
          return { data: null, error: { code: 'PGRST116', message: 'no rows' } };
        },
      };
      return builder;
    },
    rpc: async () => ({ data: null, error: null }),
  };
}

vi.mock('../supabase.js', () => ({ getServiceClient: () => fakeServiceClient() }));
vi.mock('../audit.js', () => ({ logAudit: async () => true }));

function ctxFor(userId: string, userRole: McpRole): McpAuthContext {
  return {
    channel: 'poliai',
    tokenId: null,
    userId,
    userFullName: 'Atrapa',
    userEmail: 'atrapa@example.invalid',
    userRole,
    officeId: OFFICE_ID,
    dataScopes: { cases: 'all', contacts: 'all', events: 'all', interpellations: 'all' },
    scopes: [],
  };
}

function usersUpdate() {
  const tool = getTool('users_update', 'poliai');
  if (!tool) throw new Error('users_update missing in poliai channel');
  return tool;
}

beforeEach(() => {
  updates.length = 0;
  profiles[POSEL_ID] = { id: POSEL_ID, role: 'posel', office_id: null, is_active: true };
  profiles[ADMIN_ID] = { id: ADMIN_ID, role: 'administrator', office_id: OFFICE_ID, is_active: true };
  profiles[WORKER_ID] = { id: WORKER_ID, role: 'pracownik', office_id: OFFICE_ID, is_active: true };
});

describe('users_update: konto Posła zmienia tylko Poseł (EDGE-6, reguła #28)', () => {
  const admin = ctxFor(ADMIN_ID, 'administrator');
  const posel = ctxFor(POSEL_ID, 'posel');

  it('administrator nie nadaje roli posel', async () => {
    await expect(usersUpdate().handler({ id: WORKER_ID, role: 'posel' }, admin)).rejects.toBeInstanceOf(
      ToolValidationError,
    );
    expect(updates).toEqual([]);
  });

  it('administrator nie dezaktywuje konta Posła', async () => {
    await expect(usersUpdate().handler({ id: POSEL_ID, is_active: false }, admin)).rejects.toBeInstanceOf(
      ToolValidationError,
    );
    expect(updates).toEqual([]);
  });

  it('administrator nie odbiera roli posel', async () => {
    await expect(
      usersUpdate().handler({ id: POSEL_ID, role: 'pracownik', office_id: OFFICE_ID }, admin),
    ).rejects.toBeInstanceOf(ToolValidationError);
    expect(updates).toEqual([]);
  });

  it('administrator nie aktywuje nieaktywnego konta Posła', async () => {
    profiles[POSEL_ID] = { ...profiles[POSEL_ID], is_active: false };
    await expect(usersUpdate().handler({ id: POSEL_ID, is_active: true }, admin)).rejects.toBeInstanceOf(
      ToolValidationError,
    );
    expect(updates).toEqual([]);
  });

  it('administrator zmienia pozostałe dane Posła (bez roli i aktywności)', async () => {
    const result = await usersUpdate().handler({ id: POSEL_ID, phone: '123', role: 'posel', is_active: true }, admin);
    expect(result.isError).toBeFalsy();
    expect(updates).toEqual([{ id: POSEL_ID, values: { phone: '123', role: 'posel', is_active: true } }]);
  });

  it('administrator zmienia pracownika na asystenta', async () => {
    const result = await usersUpdate().handler({ id: WORKER_ID, role: 'asystent' }, admin);
    expect(result.isError).toBeFalsy();
    expect(updates).toEqual([{ id: WORKER_ID, values: { role: 'asystent' } }]);
  });

  it('Poseł nadaje rolę posel', async () => {
    const result = await usersUpdate().handler({ id: WORKER_ID, role: 'posel' }, posel);
    expect(result.isError).toBeFalsy();
    expect(updates).toEqual([{ id: WORKER_ID, values: { role: 'posel' } }]);
  });

  it('Poseł dezaktywuje inne konto Posła', async () => {
    profiles[WORKER_ID] = { ...profiles[WORKER_ID], role: 'posel' };
    const result = await usersUpdate().handler({ id: WORKER_ID, is_active: false }, posel);
    expect(result.isError).toBeFalsy();
    expect(updates).toEqual([{ id: WORKER_ID, values: { is_active: false } }]);
  });
});
