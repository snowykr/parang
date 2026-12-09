/**
 * Browser-local appearance registry. Palettes only remap semantic color roles;
 * typography, spacing, labels and behavior never depend on the selected theme.
 */
export interface DashboardPalette {
  readonly id: string;
  readonly label: string;
  readonly mode: "light" | "dark";
  readonly canvas: string;
  readonly surface: string;
  readonly raised: string;
  readonly overlay: string;
  readonly text: string;
  readonly muted: string;
  readonly faint: string;
  readonly line: string;
  readonly control: string;
  readonly accent: string;
  readonly accentHover: string;
  readonly onAccent: string;
  readonly focus: string;
  readonly link: string;
  readonly ok: string;
  readonly okBg: string;
  readonly warn: string;
  readonly warnBg: string;
  readonly danger: string;
  readonly dangerBg: string;
  readonly info: string;
  readonly infoBg: string;
  readonly merged: string;
  readonly mergedBg: string;
  readonly backdrop: string;
}

export const DASHBOARD_PALETTES: readonly DashboardPalette[] = [
  {
    id: "parang-light",
    label: "Parang Light",
    mode: "light",
    canvas: "#f6f7f9",
    surface: "#ffffff",
    raised: "#eef0f4",
    overlay: "#ffffff",
    text: "#16181d",
    muted: "#4f5663",
    faint: "#6b7280",
    line: "#d9dde5",
    control: "#717a89",
    accent: "#4a55c8",
    accentHover: "#3d47b0",
    onAccent: "#ffffff",
    focus: "#3d47b0",
    link: "#3843a8",
    ok: "#1c6a40",
    okBg: "#e2f5ea",
    warn: "#77500a",
    warnBg: "#fbf0d9",
    danger: "#9a2841",
    dangerBg: "#fde8ed",
    info: "#334fb0",
    infoBg: "#e8edff",
    merged: "#693d9e",
    mergedBg: "#f1e9fb",
    backdrop: "#18223866",
  },
  {
    id: "parang-dark",
    label: "Parang Dark",
    mode: "dark",
    canvas: "#010102",
    surface: "#0f1011",
    raised: "#141516",
    overlay: "#17181a",
    text: "#f7f8f8",
    muted: "#a0a0a8",
    faint: "#7d7e86",
    line: "#23252a",
    control: "#626672",
    accent: "#4f5ac2",
    accentHover: "#5e6ad2",
    onAccent: "#ffffff",
    focus: "#828fff",
    link: "#a6b0ff",
    ok: "#87d7a8",
    okBg: "#173127",
    warn: "#f0c579",
    warnBg: "#332810",
    danger: "#ff9caa",
    dangerBg: "#361c26",
    info: "#bac5ff",
    infoBg: "#1b2035",
    merged: "#d6bcff",
    mergedBg: "#2c2140",
    backdrop: "#000000aa",
  },
  {
    id: "gruvbox-dark",
    label: "Gruvbox Dark",
    mode: "dark",
    canvas: "#1d2021",
    surface: "#282828",
    raised: "#32302f",
    overlay: "#3c3836",
    text: "#ebdbb2",
    muted: "#bdae93",
    faint: "#a89984",
    line: "#504945",
    control: "#928374",
    accent: "#d79921",
    accentHover: "#e0a526",
    onAccent: "#1d2021",
    focus: "#fabd2f",
    link: "#fabd2f",
    ok: "#b8bb26",
    okBg: "#2c3118",
    warn: "#fabd2f",
    warnBg: "#3a2f14",
    danger: "#fb4934",
    dangerBg: "#331612",
    info: "#83a598",
    infoBg: "#22302e",
    merged: "#d3869b",
    mergedBg: "#3a2630",
    backdrop: "#000000aa",
  },
  {
    id: "kanagawa-wave-dark",
    label: "Kanagawa Wave Dark",
    mode: "dark",
    canvas: "#1f1f28",
    surface: "#2a2a37",
    raised: "#363646",
    overlay: "#3b3b4d",
    text: "#dcd7ba",
    muted: "#c8c093",
    faint: "#a6a69c",
    line: "#54546d",
    control: "#727169",
    accent: "#7e9cd8",
    accentHover: "#8fb0e6",
    onAccent: "#1f1f28",
    focus: "#7e9cd8",
    link: "#8fb0e6",
    ok: "#98bb6c",
    okBg: "#26371f",
    warn: "#e6c384",
    warnBg: "#3a2f1f",
    danger: "#e46876",
    dangerBg: "#3c2027",
    info: "#7fb4ca",
    infoBg: "#22333a",
    merged: "#b39ad7",
    mergedBg: "#30293b",
    backdrop: "#000000aa",
  },
  {
    id: "nord-dark",
    label: "Nord Dark",
    mode: "dark",
    canvas: "#242933",
    surface: "#2e3440",
    raised: "#363e4d",
    overlay: "#3f4858",
    text: "#eceff4",
    muted: "#c2ccda",
    faint: "#a3adbd",
    line: "#454f62",
    control: "#8593a9",
    accent: "#88c0d0",
    accentHover: "#9dd0de",
    onAccent: "#192633",
    focus: "#88c0d0",
    link: "#9dd0de",
    ok: "#a3d9a5",
    okBg: "#21352b",
    warn: "#ebcb8b",
    warnBg: "#39321f",
    danger: "#d98b96",
    dangerBg: "#3a2329",
    info: "#8fbcbb",
    infoBg: "#213436",
    merged: "#b48ead",
    mergedBg: "#332a3a",
    backdrop: "#000000aa",
  },
  {
    id: "xcode-light",
    label: "Xcode Light",
    mode: "light",
    canvas: "#f7f7f8",
    surface: "#ffffff",
    raised: "#f0f1f3",
    overlay: "#ffffff",
    text: "#1f2023",
    muted: "#5c6068",
    faint: "#767b83",
    line: "#d9dbdf",
    control: "#6e747d",
    accent: "#2b5fd9",
    accentHover: "#214fb8",
    onAccent: "#ffffff",
    focus: "#214fb8",
    link: "#1f4fb8",
    ok: "#1f7a45",
    okBg: "#e3f5ea",
    warn: "#7a5209",
    warnBg: "#fbf0d9",
    danger: "#b02a3d",
    dangerBg: "#fde8eb",
    info: "#2b5fd9",
    infoBg: "#e8edff",
    merged: "#7a3fa8",
    mergedBg: "#f2e9fb",
    backdrop: "#18223866",
  },
  {
    id: "darcula-dark",
    label: "Darcula Dark",
    mode: "dark",
    canvas: "#1e1f22",
    surface: "#2b2d30",
    raised: "#34373b",
    overlay: "#3b3e42",
    text: "#dfe1e5",
    muted: "#a9adb5",
    faint: "#8b9098",
    line: "#4b4f56",
    control: "#7a7f87",
    accent: "#2f6bb5",
    accentHover: "#275b9b",
    onAccent: "#ffffff",
    focus: "#589df6",
    link: "#8ab4f8",
    ok: "#6aab73",
    okBg: "#233026",
    warn: "#d6b36a",
    warnBg: "#37301d",
    danger: "#e06c75",
    dangerBg: "#3a2226",
    info: "#589df6",
    infoBg: "#1f2c3d",
    merged: "#b07fd0",
    mergedBg: "#32263a",
    backdrop: "#000000aa",
  },
];

export const DEFAULT_LIGHT_PALETTE = "parang-light";
export const DEFAULT_DARK_PALETTE = "parang-dark";

export function dashboardPaletteCss(): string {
  return DASHBOARD_PALETTES.map(
    (palette) => `html[data-theme="${palette.id}"]{color-scheme:${palette.mode};
--canvas:${palette.canvas};--surface:${palette.surface};--raised:${palette.raised};--overlay:${palette.overlay};
--text:${palette.text};--muted:${palette.muted};--faint:${palette.faint};--line:${palette.line};--control:${palette.control};
--accent:${palette.accent};--accent-hover:${palette.accentHover};--on-accent:${palette.onAccent};--focus:${palette.focus};--link:${palette.link};
--ok:${palette.ok};--ok-bg:${palette.okBg};--warn:${palette.warn};--warn-bg:${palette.warnBg};--danger:${palette.danger};--danger-bg:${palette.dangerBg};
--info:${palette.info};--info-bg:${palette.infoBg};--merged:${palette.merged};--merged-bg:${palette.mergedBg};--backdrop:${palette.backdrop}}`,
  ).join("\n");
}
