// The ranges and defaults of a tester pool's retirement settings, apart from
// the pools' own code, so the master's checks and the pages' sheet read one
// answer.

/** Each tester setting's range and default; `tenths` allows one decimal. */
export const TESTER_SETTINGS = {
  testerIdleMinutes: { min: 10, max: 24 * 60, fallback: 30 },
  testerMaxHours: { min: 1, max: 24 * 30, fallback: 8 },
  testerCpuPercent: { min: 0.1, max: 100, fallback: 0.5, tenths: true },
  testerSentKbps: { min: 2, max: 100_000, fallback: 2 },
} as const
