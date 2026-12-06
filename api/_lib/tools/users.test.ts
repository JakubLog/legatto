import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { McpAuthContext, McpRole } from '../auth.js';
import { getTool } from './index.js';
import { ToolValidationError } from './types.js';

const POSEL_ID = '11111111-1111-4111-8111-111111111111';
const ADMIN_ID = '22222222-2222-4222-8222-222222222222';
const WORKER_ID = '33333333-3333-4333-8333-333333333333';
const OFFICE_ID = '44444444-4444-4444-8444-444444444444';

type Profile = { id: string; role: string; office_id: string | null; is_active: boolean };
const profiles: Record<string, Profile> = {};
const updates: Array<{ id: string; values: Record<string, unknown> }> = [];
// Zmiana równoległa wykonana między odczytem a zapisem (wyścig odczyt→zapis).
let beforeWrite: (() => void) | null = null;

// Minimal stand-in for the service_role client: reads profiles/offices, records profile updates
// that match every .eq() filter against the row state at write time (like PostgREST).
function fakeServiceClient() {
  return {
    from(table: string) {
      let pendingUpdate: Record<string, unknown> | null = null;
      const filters: Record<string, unknown> = {};
      const builder = {
        select: () => builder,
        update: (values: Record<string, unknown>) => {
          pendingUpdate = values;
          return builder;
        },
        eq: (column: string, value: unknown) => {
          filters[column] = value;
          return builder;
        },
        maybeSingle: async () => {
          const id = filters.id as string | undefined;
          if (table === 'offices') return { data: { id, is_active: true }, error: null };
          if (!pendingUpdate) return { data: id ? (profiles[id] ?? null) : null, error: null };
          beforeWrite?.();
          const row = id ? profiles[id] : undefined;
          const matches =
            row && Object.entries(filters).every(([column, value]) => row[column as keyof Profile] === value);
          if (!row || !matches) return { data: null, error: null };
          updates.push({ id: row.id, values: pendingUpdate });
          return { data: { ...row, ...pendingUpdate }, error: null };
        },
        single: async () => {
          const result = await builder.maybeSingle();
          return result.data ? result : { data: null, error: { code: 'PGRST116', message: 'no rows' } };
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
  beforeWrite = null;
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

  it('zapis nie przechodzi, gdy rolę zmieniono między odczytem a zapisem (Poseł awansował konto)', async () => {
    beforeWrite = () => {
      profiles[WORKER_ID] = { ...profiles[WORKER_ID], role: 'posel' };
    };
    await expect(usersUpdate().handler({ id: WORKER_ID, role: 'asystent' }, admin)).rejects.toBeInstanceOf(
      ToolValidationError,
    );
    expect(updates).toEqual([]);
    expect(profiles[WORKER_ID].role).toBe('posel');
  });

  it('zapis nie przechodzi, gdy aktywność zmieniono między odczytem a zapisem', async () => {
    profiles[WORKER_ID] = { ...profiles[WORKER_ID], is_active: false };
    beforeWrite = () => {
      profiles[WORKER_ID] = { ...profiles[WORKER_ID], role: 'posel', is_active: true };
    };
    await expect(usersUpdate().handler({ id: WORKER_ID, is_active: true }, admin)).rejects.toBeInstanceOf(
      ToolValidationError,
    );
    expect(updates).toEqual([]);
  });
});
