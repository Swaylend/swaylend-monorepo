/**
 * Turning sparse daily snapshots into a dense, per-day series.
 *
 * The indexer writes a snapshot row only on a day something happened, so the
 * rows are gappy. A chart needs a value for every day in the window, and the
 * correct value for a quiet day is "whatever it was last set to" - not zero,
 * which is what the old Sentio `WITH FILL` produced.
 */

/** Unix seconds at the UTC start of a `YYYY-MM-DD` day. */
export const utcDayStart = (date: string): number =>
  Math.floor(Date.parse(`${date}T00:00:00Z`) / 1000);

/** `YYYY-MM-DD` for today, UTC. */
export const utcToday = (): string => new Date().toISOString().slice(0, 10);

/** `YYYY-MM-DD` for `days` days before `date`. */
export const daysBefore = (date: string, days: number): string =>
  new Date(Date.parse(`${date}T00:00:00Z`) - days * 86_400_000)
    .toISOString()
    .slice(0, 10);

/** Every `YYYY-MM-DD` from `from` to `to` inclusive. */
export const dayRange = (from: string, to: string): string[] => {
  const end = Date.parse(`${to}T00:00:00Z`);
  const days: string[] = [];
  for (
    let t = Date.parse(`${from}T00:00:00Z`);
    t <= end;
    t += 86_400_000
  ) {
    days.push(new Date(t).toISOString().slice(0, 10));
  }
  return days;
};

/**
 * For each day, the most recent row at or before it.
 *
 * `rows` must be ascending by `blockDate`. `seed` is the latest row from
 * before the window, used so days at the start of the window are not blank
 * just because the last change predates them.
 */
export const alignToDays = <T extends { blockDate: string }>(
  rows: T[],
  seed: T | undefined,
  days: string[]
): Array<T | undefined> => {
  const sorted = [...rows].sort((a, b) => a.blockDate.localeCompare(b.blockDate));

  let current = seed;
  let cursor = 0;

  return days.map((day) => {
    while (cursor < sorted.length && sorted[cursor].blockDate <= day) {
      current = sorted[cursor];
      cursor++;
    }
    return current;
  });
};

/** Groups rows by a key, preserving order within each group. */
export const groupBy = <T>(rows: T[], key: (row: T) => string): Map<string, T[]> => {
  const groups = new Map<string, T[]>();
  for (const row of rows) {
    const k = key(row);
    const existing = groups.get(k);
    if (existing) existing.push(row);
    else groups.set(k, [row]);
  }
  return groups;
};
