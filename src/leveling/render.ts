import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { Resvg } from "@resvg/resvg-js";
import satori, { type Font, type SatoriOptions } from "satori";

export interface RankCardData {
  readonly displayName: string;
  readonly username: string;
  readonly avatarDataUri: string | undefined;
  readonly rank: number;
  readonly totalUsers: number;
  readonly level: number;
  readonly title: string | undefined;
  readonly totalXp: number;
  readonly currentLevelXp: number;
  readonly nextLevelXp: number;
  readonly progress: number;
  readonly weeklyXp: number;
  readonly textXp: number;
  readonly mediaXp: number;
  readonly voiceXp: number;
  readonly reactionXp: number;
  readonly messageCount: number;
  readonly voiceMinutes: number;
}

export interface WeeklyEntryData {
  readonly rank: number;
  readonly displayName: string;
  readonly avatarDataUri: string | undefined;
  readonly level: number;
  readonly title: string | undefined;
  readonly weeklyXp: number;
  readonly textXp: number;
  readonly mediaXp: number;
  readonly voiceXp: number;
  readonly reactionXp: number;
}

export interface WeeklyGraphicData {
  readonly guildName: string;
  readonly weekRange: string;
  readonly heading?: string;
  readonly xpLabel?: string;
  readonly emptyMessage?: string;
  readonly entries: readonly WeeklyEntryData[];
}

interface VNode {
  type: string;
  props: Record<string, unknown>;
}

type Child = VNode | string | number | false | null | undefined;

function el(type: string, props: Record<string, unknown>, ...children: Child[]): VNode {
  const filtered = children.filter(
    (child): child is VNode | string | number =>
      child !== false && child !== null && child !== undefined,
  );
  if (filtered.length === 0) return { type, props };
  return {
    type,
    props: {
      ...props,
      children: filtered.length === 1 ? filtered[0] : filtered,
    },
  };
}

const require = createRequire(import.meta.url);
let cachedFonts: Font[] | undefined;

function loadFonts(): Font[] {
  if (cachedFonts !== undefined) return cachedFonts;
  const load = (file: string, weight: NonNullable<Font["weight"]>): Font => ({
    name: "Inter",
    data: readFileSync(require.resolve(`@fontsource/inter/files/${file}`)),
    weight,
    style: "normal",
  });
  cachedFonts = [
    load("inter-latin-400-normal.woff", 400),
    load("inter-latin-600-normal.woff", 600),
    load("inter-latin-700-normal.woff", 700),
  ];
  return cachedFonts;
}

const COLORS = {
  bg: "#0e1016",
  surface: "#161922",
  surfaceElevated: "#1d2130",
  border: "#262b3b",
  text: "#f3f5f8",
  textSecondary: "#9aa3b2",
  textMuted: "#6c7586",
  accent: "#5865f2",
  textSource: "#5865f2",
  mediaSource: "#22c55e",
  voiceSource: "#f59e0b",
  reactionSource: "#ec4899",
  gold: "#fbbf24",
  silver: "#cbd5e1",
  bronze: "#d97706",
};

const renderSvg = satori as unknown as (node: VNode, options: SatoriOptions) => Promise<string>;

async function renderPng(node: VNode, width: number, height: number): Promise<Buffer> {
  const svg = await renderSvg(node, {
    width,
    height,
    fonts: loadFonts(),
  });
  return Buffer.from(new Resvg(svg, { fitTo: { mode: "width", value: width } }).render().asPng());
}

export async function fetchAvatarDataUri(url: string | undefined): Promise<string | undefined> {
  if (url === undefined) return undefined;
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(5_000) });
    if (!response.ok) return undefined;
    const contentType = response.headers.get("content-type") ?? "image/png";
    const buffer = Buffer.from(await response.arrayBuffer());
    return `data:${contentType};base64,${buffer.toString("base64")}`;
  } catch {
    return undefined;
  }
}

function formatNumber(value: number): string {
  return Math.floor(value).toLocaleString("en-US");
}

function formatVoiceTime(minutes: number): string {
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const rem = minutes % 60;
  return rem === 0 ? `${hours}h` : `${hours}h ${rem}m`;
}

function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}...`;
}

function avatarNode(
  avatarDataUri: string | undefined,
  displayName: string,
  size: number,
  borderColor: string,
): VNode {
  if (avatarDataUri !== undefined) {
    return el("img", {
      src: avatarDataUri,
      width: size,
      height: size,
      style: {
        width: size,
        height: size,
        borderRadius: size / 2,
        border: `2px solid ${borderColor}`,
        objectFit: "cover",
        flexShrink: 0,
      },
    });
  }
  const initial = (displayName.trim()[0] ?? "?").toUpperCase();
  return el(
    "div",
    {
      style: {
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        width: size,
        height: size,
        borderRadius: size / 2,
        backgroundColor: COLORS.surfaceElevated,
        border: `2px solid ${borderColor}`,
        color: COLORS.text,
        fontSize: Math.round(size * 0.42),
        fontWeight: 700,
        flexShrink: 0,
      },
    },
    initial,
  );
}

function sourceBar(
  textXp: number,
  mediaXp: number,
  voiceXp: number,
  reactionXp: number,
  height: number,
): VNode {
  const total = textXp + mediaXp + voiceXp + reactionXp;
  const segments = [
    { value: textXp, color: COLORS.textSource },
    { value: mediaXp, color: COLORS.mediaSource },
    { value: voiceXp, color: COLORS.voiceSource },
    { value: reactionXp, color: COLORS.reactionSource },
  ].filter((segment) => segment.value > 0);

  return el(
    "div",
    {
      style: {
        display: "flex",
        width: "100%",
        height,
        borderRadius: height,
        overflow: "hidden",
        backgroundColor: COLORS.surfaceElevated,
      },
    },
    ...(total === 0
      ? []
      : segments.map((segment) =>
          el("div", {
            style: {
              width: `${((segment.value / total) * 100).toFixed(2)}%`,
              height: "100%",
              backgroundColor: segment.color,
            },
          }),
        )),
  );
}

export async function renderRankCard(data: RankCardData): Promise<Buffer> {
  const width = 880;
  const height = 270;
  const clampedProgress = Math.max(0, Math.min(1, data.progress));
  const percent = Math.round(clampedProgress * 100);

  const statPill = (label: string, value: string): VNode =>
    el(
      "div",
      {
        style: {
          display: "flex",
          flexDirection: "column",
          flex: 1,
          padding: "10px 14px",
          borderRadius: 10,
          backgroundColor: COLORS.surfaceElevated,
          border: `1px solid ${COLORS.border}`,
        },
      },
      el(
        "div",
        {
          style: {
            fontSize: 11,
            fontWeight: 600,
            color: COLORS.textMuted,
            letterSpacing: "0.06em",
          },
        },
        label,
      ),
      el(
        "div",
        {
          style: {
            fontSize: 18,
            fontWeight: 700,
            color: COLORS.text,
            marginTop: 2,
          },
        },
        value,
      ),
    );

  const root = el(
    "div",
    {
      style: {
        display: "flex",
        width: "100%",
        height: "100%",
        boxSizing: "border-box",
        backgroundColor: COLORS.bg,
        padding: 20,
        fontFamily: "Inter",
        color: COLORS.text,
      },
    },
    el(
      "div",
      {
        style: {
          display: "flex",
          flexDirection: "row",
          alignItems: "center",
          width: "100%",
          height: "100%",
          boxSizing: "border-box",
          backgroundColor: COLORS.surface,
          border: `1px solid ${COLORS.border}`,
          borderRadius: 18,
          padding: "20px 24px",
          gap: 24,
        },
      },
      avatarNode(data.avatarDataUri, data.displayName, 118, COLORS.border),
      el(
        "div",
        {
          style: {
            display: "flex",
            flexDirection: "column",
            flex: 1,
            justifyContent: "space-between",
            height: "100%",
          },
        },
        el(
          "div",
          {
            style: {
              display: "flex",
              justifyContent: "space-between",
              alignItems: "flex-start",
              gap: 16,
            },
          },
          el(
            "div",
            { style: { display: "flex", flexDirection: "column", gap: 6 } },
            el(
              "div",
              { style: { display: "flex", alignItems: "center", gap: 10 } },
              el(
                "div",
                {
                  style: {
                    fontSize: 28,
                    fontWeight: 700,
                    color: COLORS.text,
                    lineHeight: 1.1,
                  },
                },
                truncate(data.displayName, 22),
              ),
              data.title !== undefined &&
                el(
                  "div",
                  {
                    style: {
                      display: "flex",
                      padding: "4px 10px",
                      borderRadius: 999,
                      backgroundColor: "#23283d",
                      border: "1px solid #394263",
                      color: "#c7d2fe",
                      fontSize: 13,
                      fontWeight: 600,
                    },
                  },
                  truncate(data.title, 24),
                ),
            ),
            el(
              "div",
              { style: { fontSize: 14, color: COLORS.textMuted } },
              `@${truncate(data.username, 28)}`,
            ),
          ),
          el(
            "div",
            { style: { display: "flex", alignItems: "baseline", gap: 18 } },
            el(
              "div",
              { style: { display: "flex", flexDirection: "column", alignItems: "flex-end" } },
              el(
                "div",
                {
                  style: {
                    fontSize: 11,
                    fontWeight: 600,
                    color: COLORS.textMuted,
                    letterSpacing: "0.06em",
                  },
                },
                "RANK",
              ),
              el(
                "div",
                { style: { fontSize: 24, fontWeight: 700, color: COLORS.textSecondary } },
                `#${data.rank}`,
              ),
            ),
            el(
              "div",
              { style: { display: "flex", flexDirection: "column", alignItems: "flex-end" } },
              el(
                "div",
                {
                  style: {
                    fontSize: 11,
                    fontWeight: 600,
                    color: COLORS.textMuted,
                    letterSpacing: "0.06em",
                  },
                },
                "LEVEL",
              ),
              el(
                "div",
                { style: { fontSize: 30, fontWeight: 700, color: COLORS.text } },
                String(data.level),
              ),
            ),
          ),
        ),
        el(
          "div",
          { style: { display: "flex", flexDirection: "column", gap: 6 } },
          el(
            "div",
            {
              style: {
                display: "flex",
                justifyContent: "space-between",
                fontSize: 13,
                color: COLORS.textSecondary,
                fontWeight: 600,
              },
            },
            el(
              "div",
              {},
              `${formatNumber(data.currentLevelXp)} / ${formatNumber(data.nextLevelXp)} XP`,
            ),
            el(
              "div",
              { style: { color: COLORS.textMuted } },
              `${percent}% to Level ${data.level + 1}`,
            ),
          ),
          el(
            "div",
            {
              style: {
                display: "flex",
                width: "100%",
                height: 12,
                borderRadius: 999,
                backgroundColor: COLORS.surfaceElevated,
                overflow: "hidden",
              },
            },
            el("div", {
              style: {
                width: `${Math.max(clampedProgress > 0 ? 2 : 0, Math.round(clampedProgress * 100))}%`,
                height: "100%",
                borderRadius: 999,
                backgroundColor: COLORS.accent,
              },
            }),
          ),
        ),
        el(
          "div",
          { style: { display: "flex", gap: 10 } },
          statPill("TOTAL XP", formatNumber(data.totalXp)),
          statPill("THIS WEEK", `+${formatNumber(data.weeklyXp)}`),
          statPill("MESSAGES", formatNumber(data.messageCount)),
          statPill("VOICE", formatVoiceTime(data.voiceMinutes)),
        ),
      ),
    ),
  );

  return renderPng(root, width, height);
}

function rankAccent(rank: number): string {
  switch (rank) {
    case 1:
      return COLORS.gold;
    case 2:
      return COLORS.silver;
    case 3:
      return COLORS.bronze;
    default:
      return COLORS.textMuted;
  }
}

export async function renderWeeklyGraphic(data: WeeklyGraphicData): Promise<Buffer> {
  const width = 920;
  const rowCount = Math.max(1, data.entries.length);
  const height = 166 + rowCount * 92 + 24;

  const legendItem = (label: string, color: string): VNode =>
    el(
      "div",
      { style: { display: "flex", alignItems: "center", gap: 6 } },
      el("div", {
        style: { width: 8, height: 8, borderRadius: 4, backgroundColor: color },
      }),
      el("div", { style: { fontSize: 12, color: COLORS.textSecondary, fontWeight: 600 } }, label),
    );

  const rows: VNode[] =
    data.entries.length === 0
      ? [
          el(
            "div",
            {
              style: {
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                height: 80,
                backgroundColor: COLORS.surface,
                border: `1px solid ${COLORS.border}`,
                borderRadius: 14,
                color: COLORS.textMuted,
                fontSize: 16,
              },
            },
            data.emptyMessage ?? "No XP recorded this week.",
          ),
        ]
      : data.entries.map((entry) => {
          const accent = rankAccent(entry.rank);
          const isFirst = entry.rank === 1;
          return el(
            "div",
            {
              style: {
                display: "flex",
                alignItems: "center",
                height: 80,
                backgroundColor: isFirst ? "#1a1e2b" : COLORS.surface,
                border: `1px solid ${isFirst ? "#3a3525" : COLORS.border}`,
                borderLeft: `4px solid ${accent}`,
                borderRadius: 14,
                padding: "0 22px",
                gap: 18,
              },
            },
            el(
              "div",
              {
                style: {
                  width: 38,
                  fontSize: 22,
                  fontWeight: 700,
                  color: accent,
                },
              },
              `#${entry.rank}`,
            ),
            avatarNode(entry.avatarDataUri, entry.displayName, 48, accent),
            el(
              "div",
              {
                style: {
                  display: "flex",
                  flexDirection: "column",
                  flex: 1,
                  gap: 8,
                },
              },
              el(
                "div",
                { style: { display: "flex", alignItems: "center", gap: 10 } },
                el(
                  "div",
                  { style: { fontSize: 18, fontWeight: 700, color: COLORS.text } },
                  truncate(entry.displayName, 24),
                ),
                el(
                  "div",
                  {
                    style: {
                      fontSize: 12,
                      fontWeight: 600,
                      color: COLORS.textSecondary,
                      padding: "2px 8px",
                      borderRadius: 999,
                      backgroundColor: COLORS.surfaceElevated,
                      border: `1px solid ${COLORS.border}`,
                    },
                  },
                  `LVL ${entry.level}`,
                ),
                entry.title !== undefined &&
                  el(
                    "div",
                    {
                      style: {
                        fontSize: 12,
                        fontWeight: 600,
                        color: "#c7d2fe",
                        padding: "2px 9px",
                        borderRadius: 999,
                        backgroundColor: "#23283d",
                        border: "1px solid #394263",
                      },
                    },
                    truncate(entry.title, 22),
                  ),
              ),
              sourceBar(entry.textXp, entry.mediaXp, entry.voiceXp, entry.reactionXp, 6),
            ),
            el(
              "div",
              {
                style: {
                  display: "flex",
                  flexDirection: "column",
                  alignItems: "flex-end",
                  minWidth: 130,
                },
              },
              el(
                "div",
                {
                  style: {
                    fontSize: 22,
                    fontWeight: 700,
                    color: isFirst ? COLORS.gold : COLORS.text,
                  },
                },
                `+${formatNumber(entry.weeklyXp)}`,
              ),
              el(
                "div",
                {
                  style: {
                    fontSize: 11,
                    fontWeight: 600,
                    color: COLORS.textMuted,
                    letterSpacing: "0.06em",
                  },
                },
                data.xpLabel ?? "WEEKLY XP",
              ),
            ),
          );
        });

  const root = el(
    "div",
    {
      style: {
        display: "flex",
        flexDirection: "column",
        width: "100%",
        height: "100%",
        boxSizing: "border-box",
        backgroundColor: COLORS.bg,
        padding: 24,
        fontFamily: "Inter",
        color: COLORS.text,
        gap: 18,
      },
    },
    el(
      "div",
      {
        style: {
          display: "flex",
          justifyContent: "space-between",
          alignItems: "flex-end",
          paddingBottom: 14,
          borderBottom: `1px solid ${COLORS.border}`,
        },
      },
      el(
        "div",
        { style: { display: "flex", flexDirection: "column", gap: 4 } },
        el(
          "div",
          {
            style: {
              fontSize: 12,
              fontWeight: 700,
              color: COLORS.accent,
              letterSpacing: "0.1em",
            },
          },
          truncate(data.guildName.toUpperCase(), 36),
        ),
        el(
          "div",
          { style: { fontSize: 30, fontWeight: 700, color: COLORS.text, lineHeight: 1.1 } },
          data.heading ?? "Weekly Top XP",
        ),
      ),
      el(
        "div",
        { style: { display: "flex", flexDirection: "column", alignItems: "flex-end", gap: 8 } },
        el(
          "div",
          { style: { fontSize: 14, fontWeight: 600, color: COLORS.textSecondary } },
          data.weekRange,
        ),
        el(
          "div",
          { style: { display: "flex", gap: 14 } },
          legendItem("Text", COLORS.textSource),
          legendItem("Media/Links", COLORS.mediaSource),
          legendItem("Voice", COLORS.voiceSource),
          legendItem("Reactions", COLORS.reactionSource),
        ),
      ),
    ),
    el("div", { style: { display: "flex", flexDirection: "column", gap: 12 } }, ...rows),
  );

  return renderPng(root, width, height);
}
