// Which partner a dealership / showroom is assigned to, using the SAME rule as auto-assignment in
// server/services/workOrderService.ts: a showroom's own active allocation wins (lowest priority
// number first); otherwise the showroom inherits its dealership's active allocation.
// Rows come from GET /api/allocations (each has level, levelId, priority, active, partner).

export interface AllocationRow {
  level: 'DEALERSHIP' | 'SHOWROOM' | string;
  levelId: string;
  priority?: number | null;
  active?: boolean | null;
  partner?: { id: string; displayName: string } | null;
}

export interface AssignedPartner {
  partner: { id: string; displayName: string };
  via: 'SHOWROOM' | 'DEALERSHIP';
}

function best(rows: AllocationRow[], level: string, levelId?: string | null): AllocationRow | undefined {
  if (!levelId) return undefined;
  return rows
    .filter((a) => a.level === level && a.levelId === levelId && a.active !== false && a.partner)
    .sort((a, b) => (a.priority ?? 999) - (b.priority ?? 999))[0];
}

export function dealershipPartner(rows: AllocationRow[], dealershipId: string): AssignedPartner | undefined {
  const a = best(rows, 'DEALERSHIP', dealershipId);
  return a?.partner ? { partner: a.partner, via: 'DEALERSHIP' } : undefined;
}

export function showroomPartner(rows: AllocationRow[], showroomId: string, dealershipId?: string | null): AssignedPartner | undefined {
  const own = best(rows, 'SHOWROOM', showroomId);
  if (own?.partner) return { partner: own.partner, via: 'SHOWROOM' };
  const inherited = best(rows, 'DEALERSHIP', dealershipId);
  return inherited?.partner ? { partner: inherited.partner, via: 'DEALERSHIP' } : undefined;
}
