/**
 * Night pause for timed checks, so the database can sleep.
 * Off unless TIMERS_NIGHT_PAUSE=true. Quiet from 22:00 to 08:00 IST.
 * Only the timers skip; anything a user does still runs at once.
 */
export function nightPaused(now: number = Date.now()): boolean {
  if (process.env.TIMERS_NIGHT_PAUSE !== 'true') return false;
  const hourIST = new Date(now + 5.5 * 60 * 60 * 1000).getUTCHours();
  return hourIST >= 22 || hourIST < 8;
}
