import { type CSSVariablesResolver, createTheme, rem } from "@mantine/core";

/**
 * Design system for the app. A calm neutral surface with one accent (indigo). Status colours are semantic and used
 * only for state: green = pass/allowed, red = fail/production, amber = waiting on a human, violet = skipped by policy.
 */
export const theme = createTheme({
  primaryColor: "indigo",
  primaryShade: { light: 6, dark: 5 },
  fontFamily: "'Inter Variable', -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif",
  fontFamilyMonospace: "'SF Mono', 'JetBrains Mono', ui-monospace, Menlo, monospace",
  headings: { fontFamily: "'Inter Variable', -apple-system, sans-serif", fontWeight: "620" },
  defaultRadius: "md",
  cursorType: "pointer",
  fontSizes: { xs: rem(11.5), sm: rem(13), md: rem(14), lg: rem(16), xl: rem(20) },
  radius: { xs: rem(4), sm: rem(6), md: rem(8), lg: rem(12), xl: rem(16) },
  spacing: { xs: rem(8), sm: rem(12), md: rem(16), lg: rem(20), xl: rem(28) },
  colors: {
    // Slightly cool, low-chroma greys for surfaces and text.
    slate: [
      "#f8f9fb",
      "#f1f3f6",
      "#e4e7ec",
      "#cfd4dc",
      "#a0a8b5",
      "#6b7482",
      "#4a5260",
      "#353b46",
      "#22262e",
      "#16191f",
    ],
    dark: [
      "#c9ccd3",
      "#a3a8b2",
      "#7c818c",
      "#5a5f69",
      "#3a3e47",
      "#2a2d34",
      "#1f2127",
      "#17191e",
      "#121317",
      "#0c0d10",
    ],
  },
  components: {
    Button: { defaultProps: { radius: "md" } },
    ActionIcon: { defaultProps: { variant: "subtle", color: "gray", radius: "md" } },
    Tooltip: { defaultProps: { withArrow: true, openDelay: 350, fz: "xs" } },
    Modal: {
      defaultProps: {
        radius: "lg",
        centered: true,
        overlayProps: { backgroundOpacity: 0.35, blur: 3 },
        transitionProps: { transition: "pop", duration: 160 },
        closeButtonProps: { "aria-label": "Close" },
      },
    },
    Badge: {
      defaultProps: { radius: "sm", variant: "light" },
      styles: { root: { textTransform: "none", fontWeight: 600, letterSpacing: 0 } },
    },
    TextInput: { defaultProps: { radius: "md" } },
    Textarea: { defaultProps: { radius: "md" } },
    Select: {
      defaultProps: {
        radius: "md",
        comboboxProps: { transitionProps: { transition: "pop", duration: 120 } },
      },
    },
    Tabs: { styles: { tab: { fontWeight: 550 } } },
    Kbd: { styles: { root: { fontSize: rem(10.5), padding: `0 ${rem(5)}`, lineHeight: rem(17) } } },
  },
});

export const cssVariablesResolver: CSSVariablesResolver = () => ({
  variables: {},
  light: {
    "--app-bg": "#f6f7f9",
    "--app-surface": "#ffffff",
    "--app-surface-2": "#f1f3f6",
    "--app-border": "#e4e7ec",
    "--app-border-strong": "#cfd4dc",
    "--app-text": "#16191f",
    "--app-text-2": "#4a5260",
    "--app-text-3": "#5d6573",
    "--app-accent-soft": "rgba(76, 110, 245, 0.08)",
    "--app-shadow": "0 1px 2px rgba(16, 24, 40, 0.04), 0 1px 3px rgba(16, 24, 40, 0.06)",
    "--app-shadow-lg": "0 12px 32px -8px rgba(16, 24, 40, 0.18), 0 4px 8px -4px rgba(16, 24, 40, 0.08)",
  },
  dark: {
    "--app-bg": "#0f1014",
    "--app-surface": "#16171c",
    "--app-surface-2": "#1c1e24",
    "--app-border": "#26282f",
    "--app-border-strong": "#33363e",
    "--app-text": "#eceef2",
    "--app-text-2": "#b3b8c2",
    "--app-text-3": "#838996",
    "--app-accent-soft": "rgba(116, 143, 252, 0.12)",
    "--app-shadow": "0 1px 2px rgba(0, 0, 0, 0.4)",
    "--app-shadow-lg": "0 16px 40px -8px rgba(0, 0, 0, 0.6), 0 4px 12px -4px rgba(0, 0, 0, 0.4)",
  },
});

export type Tone =
  | "pass"
  | "fail"
  | "blocked"
  | "inconclusive"
  | "skipped"
  | "not_tested"
  | "running"
  | "planned";

export const STATUS_META: Record<string, { color: string; label: string; tone: Tone }> = {
  PASS: { color: "teal", label: "Passed", tone: "pass" },
  FAIL: { color: "red", label: "Failed", tone: "fail" },
  BLOCKED: { color: "orange", label: "Blocked", tone: "blocked" },
  INCONCLUSIVE: { color: "yellow", label: "Inconclusive", tone: "inconclusive" },
  SKIPPED: { color: "violet", label: "Skipped", tone: "skipped" },
  NOT_TESTED: { color: "gray", label: "Not tested", tone: "not_tested" },
  RUNNING: { color: "indigo", label: "Running", tone: "running" },
  PLANNED: { color: "gray", label: "Planned", tone: "planned" },
};

export const ENV_META: Record<string, { color: string; label: string }> = {
  local: { color: "teal", label: "Local" },
  test: { color: "cyan", label: "Test" },
  staging: { color: "yellow", label: "Staging" },
  production: { color: "red", label: "Production" },
  unknown: { color: "red", label: "Unknown · treated as production" },
};
