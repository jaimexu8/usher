export interface LevelCurve {
  readonly a: number;
  readonly b: number;
  readonly c: number;
}

export interface LevelingConfig {
  readonly guildId: string;
  readonly levelUpChannelId: string;
  readonly announcementChannelId: string;
  readonly dailyRecapChannelId: string;
  readonly weeklyRecapChannelId: string;
  readonly anchorVoiceChannelId: string;
  readonly textXp: number;
  readonly textCooldownMs: number;
  readonly mediaXp: number;
  readonly mediaCooldownMs: number;
  readonly reactionXp: number;
  readonly voiceMinEligibleUsers: number;
  readonly duoVoiceDailyCapMinutes: number;
  readonly voiceTickMs: number;
  readonly weeklyTimeZone: string;
  readonly dailyPostHour: number;
  readonly dailyPostMinute: number;
  readonly weeklyPostDay: number;
  readonly weeklyPostHour: number;
  readonly weeklyTopCount: number;
  readonly curve: LevelCurve;
}

export const LEVELING_CONFIG: LevelingConfig = {
  guildId: "401520007227506698",
  levelUpChannelId: "454356608206635009",
  announcementChannelId: "783199093232762882",
  dailyRecapChannelId: "783199093232762882",
  weeklyRecapChannelId: "434136230406651905",
  anchorVoiceChannelId: "1108254377564704868",
  textXp: 15,
  textCooldownMs: 30_000,
  mediaXp: 30,
  mediaCooldownMs: 60_000,
  reactionXp: 5,
  voiceMinEligibleUsers: 2,
  duoVoiceDailyCapMinutes: 180,
  voiceTickMs: 60_000,
  weeklyTimeZone: "America/New_York",
  dailyPostHour: 0,
  dailyPostMinute: 30,
  weeklyPostDay: 0,
  weeklyPostHour: 12,
  weeklyTopCount: 5,
  curve: { a: 0.5, b: 20, c: 100 },
};

const URL_PATTERN = /https?:\/\/\S+/i;

export function hasLinkOrMedia(content: string, attachmentCount: number): boolean {
  return attachmentCount > 0 || URL_PATTERN.test(content);
}

export function xpForNextLevel(level: number, curve: LevelCurve = LEVELING_CONFIG.curve): number {
  const safeLevel = Math.max(0, Math.floor(level));
  return Math.round(curve.a * safeLevel * safeLevel + curve.b * safeLevel + curve.c);
}

export function totalXpForLevel(level: number, curve: LevelCurve = LEVELING_CONFIG.curve): number {
  const target = Math.max(0, Math.floor(level));
  let total = 0;
  for (let i = 0; i < target; i++) {
    total += xpForNextLevel(i, curve);
  }
  return total;
}

export interface LevelProgress {
  readonly level: number;
  readonly totalXp: number;
  readonly currentLevelXp: number;
  readonly nextLevelXp: number;
  readonly remainingXp: number;
  readonly progress: number;
}

export function levelProgress(
  totalXp: number,
  curve: LevelCurve = LEVELING_CONFIG.curve,
): LevelProgress {
  const safeXp = Math.max(0, Math.floor(totalXp));
  let level = 0;
  let remaining = safeXp;
  for (;;) {
    const needed = xpForNextLevel(level, curve);
    if (remaining < needed) {
      return {
        level,
        totalXp: safeXp,
        currentLevelXp: remaining,
        nextLevelXp: needed,
        remainingXp: needed - remaining,
        progress: needed > 0 ? remaining / needed : 0,
      };
    }
    remaining -= needed;
    level += 1;
  }
}

export function voiceXpPerMinute(eligibleCount: number): number {
  return eligibleCount >= LEVELING_CONFIG.voiceMinEligibleUsers ? eligibleCount - 1 : 0;
}

interface LocalDateParts {
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly weekday: number;
  readonly hour: number;
  readonly minute: number;
}

const WEEKDAY_INDEX: Readonly<Record<string, number>> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

const formatters = new Map<string, Intl.DateTimeFormat>();

function getFormatter(timeZone: string): Intl.DateTimeFormat {
  let formatter = formatters.get(timeZone);
  if (formatter === undefined) {
    formatter = new Intl.DateTimeFormat("en-US", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      weekday: "short",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    });
    formatters.set(timeZone, formatter);
  }
  return formatter;
}

export function localDateParts(timestampMs: number, timeZone: string): LocalDateParts {
  const parts = getFormatter(timeZone).formatToParts(new Date(timestampMs));
  const lookup = (type: Intl.DateTimeFormatPartTypes): string =>
    parts.find((part) => part.type === type)?.value ?? "";
  return {
    year: Number(lookup("year")),
    month: Number(lookup("month")),
    day: Number(lookup("day")),
    weekday: WEEKDAY_INDEX[lookup("weekday")] ?? 0,
    hour: Number(lookup("hour")),
    minute: Number(lookup("minute")),
  };
}

function formatIsoDate(date: Date): string {
  const year = String(date.getUTCFullYear()).padStart(4, "0");
  const month = String(date.getUTCMonth() + 1).padStart(2, "0");
  const day = String(date.getUTCDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

export function shiftIsoDate(isoDate: string, deltaDays: number): string {
  const [year = 0, month = 1, day = 1] = isoDate.split("-").map(Number);
  const utc = new Date(Date.UTC(year, month - 1, day + deltaDays));
  return formatIsoDate(utc);
}

export function weekKeyForTimestamp(
  timestampMs: number,
  config: Pick<
    LevelingConfig,
    "weeklyTimeZone" | "weeklyPostDay" | "weeklyPostHour"
  > = LEVELING_CONFIG,
): string {
  const local = localDateParts(timestampMs, config.weeklyTimeZone);
  let daysBack = (local.weekday - config.weeklyPostDay + 7) % 7;
  if (daysBack === 0 && local.hour < config.weeklyPostHour) {
    daysBack = 7;
  }
  const startDate = new Date(Date.UTC(local.year, local.month - 1, local.day - daysBack));
  return formatIsoDate(startDate);
}

export function previousWeekKey(weekKey: string): string {
  return shiftIsoDate(weekKey, -7);
}

export function previousDayKey(dayKey: string): string {
  return shiftIsoDate(dayKey, -1);
}

export function formatWeekRange(weekKey: string): string {
  const endKey = shiftIsoDate(weekKey, 7);
  const formatShort = (iso: string): string => {
    const [year = 0, month = 1, day = 1] = iso.split("-").map(Number);
    return new Intl.DateTimeFormat("en-US", {
      month: "short",
      day: "numeric",
      timeZone: "UTC",
    }).format(new Date(Date.UTC(year, month - 1, day)));
  };
  return `${formatShort(weekKey)} - ${formatShort(endKey)}`;
}

export function dayKeyForTimestamp(
  timestampMs: number,
  timeZone: string = LEVELING_CONFIG.weeklyTimeZone,
): string {
  const local = localDateParts(timestampMs, timeZone);
  return `${String(local.year).padStart(4, "0")}-${String(local.month).padStart(2, "0")}-${String(local.day).padStart(2, "0")}`;
}

export function monthKeyForTimestamp(
  timestampMs: number,
  timeZone: string = LEVELING_CONFIG.weeklyTimeZone,
): string {
  const local = localDateParts(timestampMs, timeZone);
  return `${String(local.year).padStart(4, "0")}-${String(local.month).padStart(2, "0")}`;
}

export function formatDayLabel(dayKey: string): string {
  const [year = 0, month = 1, day = 1] = dayKey.split("-").map(Number);
  return new Intl.DateTimeFormat("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
    timeZone: "UTC",
  }).format(new Date(Date.UTC(year, month - 1, day)));
}

export function formatMonthLabel(monthKey: string): string {
  const [year = 0, month = 1] = monthKey.split("-").map(Number);
  return new Intl.DateTimeFormat("en-US", {
    month: "long",
    year: "numeric",
    timeZone: "UTC",
  }).format(new Date(Date.UTC(year, month - 1, 1)));
}
