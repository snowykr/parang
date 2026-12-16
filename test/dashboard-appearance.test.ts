import { expect, test } from "bun:test";
import { dashboardAppearanceMarkup, dashboardThemeBootScript } from "../src/http/dashboard-appearance.js";
import { dashboardStyles } from "../src/http/dashboard-styles.js";
import {
  DASHBOARD_PALETTES,
  DEFAULT_DARK_PALETTE,
  DEFAULT_LIGHT_PALETTE,
  dashboardPaletteCss,
} from "../src/http/dashboard-theme.js";
import { createDashboardApp } from "./fixtures/dashboard-app.js";

function luminance(hex: string): number {
  const value = hex.replace("#", "");
  const channels = [0, 2, 4].map((offset) => Number.parseInt(value.slice(offset, offset + 2), 16) / 255);
  const linear = channels.map((channel) => (channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4));
  return 0.2126 * linear[0]! + 0.7152 * linear[1]! + 0.0722 * linear[2]!;
}

function contrast(foreground: string, background: string): number {
  const [lighter, darker] = [luminance(foreground), luminance(background)].sort((left, right) => right - left);
  return (lighter! + 0.05) / (darker! + 0.05);
}

test("appearance ships the two foundation palettes plus the five curated presets", () => {
  expect(DASHBOARD_PALETTES).toHaveLength(7);
  expect(DASHBOARD_PALETTES.filter((palette) => palette.mode === "light").map((palette) => palette.id)).toEqual([
    "parang-light",
    "xcode-light",
  ]);
  expect(DASHBOARD_PALETTES.filter((palette) => palette.mode === "dark").map((palette) => palette.id)).toEqual([
    "parang-dark",
    "gruvbox-dark",
    "kanagawa-wave-dark",
    "nord-dark",
    "darcula-dark",
  ]);
  expect(DEFAULT_LIGHT_PALETTE).toBe("parang-light");
  expect(DEFAULT_DARK_PALETTE).toBe("parang-dark");
  const css = dashboardPaletteCss();
  for (const palette of DASHBOARD_PALETTES) {
    expect(css).toContain(`html[data-theme="${palette.id}"]`);
    for (const token of [
      "--canvas",
      "--surface",
      "--raised",
      "--text",
      "--muted",
      "--line",
      "--control",
      "--accent",
      "--on-accent",
      "--focus",
      "--ok",
      "--warn",
      "--danger",
      "--info",
      "--merged",
      "--backdrop",
    ]) {
      expect(css).toContain(token);
    }
  }
});

test("every palette meets WCAG AA for real semantic token pairs", () => {
  for (const palette of DASHBOARD_PALETTES) {
    const pairs: Array<[string, string, string, number]> = [
      ["text/canvas", palette.text, palette.canvas, 4.5],
      ["muted/surface", palette.muted, palette.surface, 4.5],
      ["on-accent/accent", palette.onAccent, palette.accent, 4.5],
      ["on-accent/accent-hover", palette.onAccent, palette.accentHover, 4.5],
      ["control/canvas boundary", palette.control, palette.canvas, 3],
      ["focus/surface ring", palette.focus, palette.surface, 3],
      ["ok", palette.ok, palette.okBg, 4.5],
      ["warn", palette.warn, palette.warnBg, 4.5],
      ["danger", palette.danger, palette.dangerBg, 4.5],
      ["info", palette.info, palette.infoBg, 4.5],
      ["merged", palette.merged, palette.mergedBg, 4.5],
    ];
    for (const [label, foreground, background, minimum] of pairs) {
      expect(contrast(foreground, background), `${palette.id} ${label}`).toBeGreaterThanOrEqual(minimum);
    }
  }
});

test("the stylesheet keeps shipped badge families on semantic roles in every theme", () => {
  expect(dashboardStyles).toContain(".chip.verdict-approved,.chip.queued-ready{color:var(--ok)");
  expect(dashboardStyles).toContain(".chip.verdict-changes,.chip.queued-ci-failed");
  expect(dashboardStyles).toContain(".chip.verdict-ci,.chip.queued-ci-running{color:var(--warn)");
  expect(dashboardStyles).toContain(".chip.verdict-merged{color:var(--merged)");
  expect(dashboardStyles).not.toContain("#a78bfa");
  expect(dashboardStyles).toContain("[hidden]{display:none!important}");
  expect(dashboardStyles).toContain("@media (forced-colors:active)");
  expect(dashboardStyles).toContain("@media (prefers-reduced-motion:reduce)");
  expect(dashboardStyles).toContain("@media (pointer:coarse)");
  expect(dashboardStyles).toContain("min-height:44px");
});

test("appearance exposes only mode and palette controls, never a reset action", () => {
  expect(dashboardAppearanceMarkup).toContain('id="appearance"');
  expect(dashboardAppearanceMarkup).toContain('data-appearance-mode="system"');
  expect(dashboardAppearanceMarkup).toContain('data-appearance-mode="light"');
  expect(dashboardAppearanceMarkup).toContain('data-appearance-mode="dark"');
  expect(dashboardAppearanceMarkup).toContain('id="appearance-light"');
  expect(dashboardAppearanceMarkup).toContain('id="appearance-dark"');
  expect(dashboardAppearanceMarkup).not.toMatch(/reset/i);
  expect(dashboardAppearanceMarkup).not.toContain("swatch");
});

interface FakeStorage {
  readonly getItem: (key: string) => string | null;
  readonly setItem: (key: string, value: string) => void;
}

function boot(storage: FakeStorage, prefersDark: boolean) {
  const root = { dataset: {} as Record<string, string> };
  const window = {
    matchMedia: () => ({ matches: prefersDark, addEventListener: () => {} }),
    dispatchEvent: () => true,
    __parangAppearance: undefined as unknown,
  } as {
    matchMedia: () => { matches: boolean; addEventListener: () => void };
    dispatchEvent: () => boolean;
    __parangAppearance?: {
      state: { mode: string; light: string; dark: string };
      resolve: () => { mode: string; palette: string };
      save: (next: Record<string, string>) => void;
    };
  };
  const document = { documentElement: root };
  new Function("window", "document", "localStorage", dashboardThemeBootScript)(window, document, storage);
  return { window, root };
}

test("theme boot resolves System live, validates stored ids, and survives blocked storage", () => {
  const writes: string[] = [];
  const memory = new Map<string, string>();
  const storage: FakeStorage = {
    getItem: (key) => memory.get(key) ?? null,
    setItem: (key, value) => {
      memory.set(key, value);
      writes.push(value);
    },
  };
  const system = boot(storage, true);
  expect(system.root.dataset.theme).toBe("parang-dark");
  expect(system.root.dataset.mode).toBe("system");
  system.window.__parangAppearance!.save({ mode: "light" });
  expect(system.root.dataset.theme).toBe("parang-light");
  expect(JSON.parse(writes.at(-1)!)).toEqual({ mode: "light", light: "parang-light", dark: "parang-dark" });

  memory.set("parang.appearance.v1", JSON.stringify({ mode: "system", light: "nord-dark", dark: "parang-dark" }));
  expect(boot(storage, true).root.dataset.theme).toBe("parang-dark");
  memory.set("parang.appearance.v1", JSON.stringify({ mode: "not-a-mode", light: "nope", dark: "also-nope" }));
  const invalid = boot(storage, false);
  expect(invalid.root.dataset.theme).toBe("parang-light");
  expect(invalid.window.__parangAppearance!.state).toEqual({
    mode: "system",
    light: "parang-light",
    dark: "parang-dark",
  });

  const blocked = boot(
    {
      getItem: () => {
        throw new Error("SecurityError");
      },
      setItem: () => {
        throw new Error("SecurityError");
      },
    },
    false,
  );
  expect(blocked.root.dataset.theme).toBe("parang-light");
  blocked.window.__parangAppearance!.save({ mode: "dark" });
  expect(blocked.root.dataset.theme).toBe("parang-dark");
});

/**
 * The fixture runs only the main page script, whose initAppearance() needs the head boot
 * script's window.__parangAppearance. Boot runs first against a document that resolves to the
 * app's document once it exists, so the page's own primitives build the palette selects (one
 * select-id counter, one outside-dismiss listener set). linkedom windows write properties
 * through to globalThis, so the API is published only while the page script initializes;
 * a leaked API would make later pages bind their selects to an earlier test's document.
 * The Light palette select has exactly two options, like the former board sort.
 */
async function paletteSelects() {
  const storage = new Map<string, string>();
  const localStorage = {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => {
      storage.set(key, value);
    },
  };
  let target: Document | null = null;
  const pending = { dataset: {} as Record<string, string> };
  const bootDocument = {
    get documentElement() {
      return target?.documentElement ?? pending;
    },
  };
  const bootWindow: { matchMedia: () => unknown; __parangAppearance?: { apply: () => void } } = {
    matchMedia: () => ({ matches: false, addEventListener: () => {} }),
  };
  new Function("window", "document", "localStorage", dashboardThemeBootScript)(bootWindow, bootDocument, localStorage);
  const api = bootWindow.__parangAppearance!;
  const globals = globalThis as { __parangAppearance?: unknown };
  globals.__parangAppearance = api;
  let app: Awaited<ReturnType<typeof createDashboardApp>>;
  try {
    app = await createDashboardApp();
  } finally {
    delete globals.__parangAppearance;
  }
  target = app.document;
  api.apply();
  const light = app.document.querySelector<HTMLButtonElement>("#appearance-light .ui-select-trigger")!;
  const dark = app.document.querySelector<HTMLButtonElement>("#appearance-dark .ui-select-trigger")!;
  expect(app.document.querySelectorAll("#appearance .ui-select")).toHaveLength(2);
  return { app, light, dark, storage };
}

test("the in-page select opens from the keyboard, closes on Escape, and dismisses outside", async () => {
  const { app, light: trigger } = await paletteSelects();
  const select = trigger.closest(".ui-select") as HTMLElement;
  const keyboard = (key: string) => {
    const event = new app.window.Event("keydown", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "key", { value: key });
    return event;
  };
  trigger.focus();
  trigger.dispatchEvent(keyboard("ArrowDown"));
  await app.settle();
  expect(select.dataset.open).toBe("true");
  expect(trigger.getAttribute("aria-expanded")).toBe("true");
  const option = app.document.activeElement!;
  expect(option.getAttribute("role")).toBe("option");
  option.dispatchEvent(keyboard("Escape"));
  await app.settle();
  expect(select.dataset.open).toBe("false");
  expect(trigger.getAttribute("aria-expanded")).toBe("false");
  expect(app.document.activeElement).toBe(trigger);
  trigger.click();
  await app.settle();
  expect(select.dataset.open).toBe("true");
  app.document.body.dispatchEvent(new app.window.Event("pointerdown", { bubbles: true }));
  await app.settle();
  expect(select.dataset.open).toBe("false");
});

test("collapsed dashboard selects expose their selected labels without changing their action names", async () => {
  const { app, light, dark } = await paletteSelects();
  const description = (trigger: HTMLButtonElement) =>
    app.document.getElementById(trigger.getAttribute("aria-describedby") ?? "");

  expect(light.getAttribute("aria-label")).toBe("Light palette");
  expect(description(light)?.textContent).toBe("Parang Light");
  expect(dark.getAttribute("aria-label")).toBe("Dark palette");
  expect(description(dark)?.textContent).toBe("Parang Dark");
  expect(description(dark)?.id).not.toBe(description(light)?.id);

  light.click();
  await app.click("#appearance-light [data-value=xcode-light]");
  expect(light.getAttribute("aria-expanded")).toBe("false");
  expect(light.getAttribute("aria-label")).toBe("Light palette");
  expect(description(light)?.textContent).toBe("Xcode Light");
});

test("the Overview filter is one icon-only funnel accented only for an applied repository restriction", async () => {
  const app = await createDashboardApp();
  const trigger = app.document.querySelector<HTMLButtonElement>("#board-filter-trigger")!;
  const actions = app.document.querySelector<HTMLElement>("#board-actions")!;
  expect(trigger.parentElement).toBe(actions);
  expect(trigger.nextElementSibling?.id).toBe("manage-workers");
  expect(trigger.closest(".section-head")?.querySelector("h2")?.textContent).toBe("Pull requests");
  expect(trigger.getAttribute("aria-label")).toBe("Filter pull requests");
  expect(trigger.getAttribute("aria-haspopup")).toBe("dialog");
  expect(trigger.classList.contains("icon-btn")).toBe(true);
  expect(trigger.classList.contains("compact")).toBe(false);
  expect(trigger.textContent?.trim()).toBe("");
  expect(trigger.querySelector("svg")).not.toBeNull();
  expect(trigger.dataset.active).toBe("false");
  expect(trigger.hasAttribute("aria-describedby")).toBe(false);

  // Sort-only never highlights the funnel.
  await app.openBoardFilter();
  await app.click("#board-sort-toggle");
  await app.applyFilter();
  expect(app.client.state.cardSortDirection).toBe("asc");
  expect(trigger.dataset.active).toBe("false");
  expect(trigger.hasAttribute("aria-describedby")).toBe(false);

  // A draft restriction is not applied state; Cancel leaves the funnel neutral.
  await app.openBoardFilter();
  await app.toggleFilterRepository("acme/api", true);
  await app.cancelFilter();
  expect(trigger.dataset.active).toBe("false");

  await app.openBoardFilter();
  await app.toggleFilterRepository("acme/api", true);
  await app.applyFilter();
  expect(trigger.dataset.active).toBe("true");
  const note = app.document.getElementById(trigger.getAttribute("aria-describedby") ?? "");
  expect(note?.textContent).toBe("Filters applied");
  expect(note?.classList.contains("sr-only")).toBe(true);
  expect(trigger.textContent?.trim()).toBe("");

  await app.openBoardFilter();
  await app.selectAllRepositories();
  await app.applyFilter();
  expect(trigger.dataset.active).toBe("false");
  expect(trigger.hasAttribute("aria-describedby")).toBe(false);
});

test("the active funnel accent keeps forced-colors and coarse-pointer support", () => {
  expect(dashboardStyles).toContain(
    ".filter-trigger[data-active=true]{color:var(--accent);border-color:var(--accent)}",
  );
  const forced = dashboardStyles.slice(dashboardStyles.indexOf("@media (forced-colors:active)"));
  expect(forced).toContain(".filter-trigger[data-active=true]{border:2px solid Highlight;color:Highlight}");
  const coarse = dashboardStyles.slice(
    dashboardStyles.indexOf("@media (pointer:coarse)"),
    dashboardStyles.indexOf("@media (forced-colors:active)"),
  );
  expect(coarse).toContain(
    ".icon-btn,.icon-button,.icon-btn.compact,.card-top-actions .icon-button{width:44px;height:44px",
  );
  expect(coarse).toContain(".filter-option{min-height:44px");
  expect(dashboardStyles).not.toContain(".board-controls");
});

test("palette tap survives WebKit's ancestor focus before click", async () => {
  const { app, storage } = await paletteSelects();
  expect(app.document.documentElement.dataset.theme).toBe("parang-light");
  app.document.querySelector<HTMLButtonElement>('[data-appearance-mode="dark"]')!.click();
  const trigger = app.document.querySelector<HTMLButtonElement>("#appearance-dark .ui-select-trigger")!;
  trigger.click();
  const option = app.document.querySelector<HTMLButtonElement>('#appearance-dark [data-value="nord-dark"]')!;
  const down = new app.window.Event("pointerdown", { bubbles: true });
  Object.defineProperties(down, { pointerType: { value: "touch" }, button: { value: 0 } });
  option.dispatchEvent(down);
  option.dispatchEvent(new app.window.Event("pointerup", { bubbles: true }));
  app.document.querySelector("#appearance")!.dispatchEvent(new app.window.Event("focusin", { bubbles: true }));
  expect(trigger.getAttribute("aria-expanded")).toBe("true");
  option.click();
  expect(trigger.getAttribute("aria-expanded")).toBe("false");
  expect(app.document.documentElement.dataset.theme).toBe("nord-dark");
  expect(app.document.querySelector("#appearance-dark .ui-select-label")?.textContent).toBe("Nord Dark");
  expect(JSON.parse(storage.get("parang.appearance.v1")!).dark).toBe("nord-dark");
});

test("pointer focus changes cannot dismiss a select before its option click", async () => {
  const { app, light: trigger } = await paletteSelects();
  const root = trigger.closest<HTMLElement>(".ui-select")!;
  const menu = root.querySelector<HTMLElement>(".ui-select-menu")!;
  // #appearance contains the palette select, so the outside target is the Overview action instead.
  const outside = app.document.querySelector<HTMLElement>("#manage-workers")!;
  const ancestor = root.parentElement!;
  const pointer = (target: Element, type: string, pointerType = "touch", pointerId = 7, button = 0) => {
    const event = new app.window.Event(type, { bubbles: true });
    Object.defineProperties(event, {
      pointerType: { value: pointerType },
      pointerId: { value: pointerId },
      button: { value: button },
    });
    target.dispatchEvent(event);
  };
  const focusOutside = () => outside.dispatchEvent(new app.window.Event("focusin", { bubbles: true }));

  trigger.click();
  const option = menu.querySelector<HTMLButtonElement>('[data-value="xcode-light"]')!;
  pointer(option, "pointerdown");
  pointer(option, "pointerup");
  await new Promise((resolve) => setTimeout(resolve, 30));
  ancestor.dispatchEvent(new app.window.Event("focusin", { bubbles: true }));
  expect(menu.hidden).toBe(false);
  option.click();
  expect(menu.hidden).toBe(true);
  expect(root.querySelector(".ui-select-label")?.textContent).toBe("Xcode Light");

  trigger.click();
  pointer(menu.querySelector('[data-value="parang-light"]')!, "pointerdown");
  focusOutside();
  expect(menu.hidden).toBe(true);

  trigger.click();
  pointer(menu.querySelector('[data-value="parang-light"]')!, "pointerdown");
  pointer(menu, "pointerup", "touch", 8);
  pointer(menu, "pointercancel", "touch", 8);
  await new Promise((resolve) => setTimeout(resolve, 10));
  ancestor.dispatchEvent(new app.window.Event("focusin", { bubbles: true }));
  expect(menu.hidden).toBe(false);
  pointer(menu, "pointercancel");
  ancestor.dispatchEvent(new app.window.Event("focusin", { bubbles: true }));
  expect(menu.hidden).toBe(true);

  trigger.click();
  pointer(menu.querySelector('[data-value="parang-light"]')!, "pointerdown");
  pointer(menu, "pointerup");
  await new Promise((resolve) => setTimeout(resolve, 550));
  ancestor.dispatchEvent(new app.window.Event("focusin", { bubbles: true }));
  expect(menu.hidden).toBe(true);

  trigger.click();
  const nextOption = menu.querySelector<HTMLButtonElement>('[data-value="parang-light"]')!;
  pointer(nextOption, "pointerdown", "touch", 7);
  pointer(nextOption, "pointerup", "touch", 7);
  await new Promise((resolve) => setTimeout(resolve, 300));
  pointer(nextOption, "pointerdown", "touch", 8);
  await new Promise((resolve) => setTimeout(resolve, 250));
  pointer(nextOption, "pointerup", "touch", 8);
  ancestor.dispatchEvent(new app.window.Event("focusin", { bubbles: true }));
  expect(menu.hidden).toBe(false);
  nextOption.click();
  expect(root.querySelector(".ui-select-label")?.textContent).toBe("Parang Light");

  trigger.click();
  pointer(outside, "pointerdown");
  expect(menu.hidden).toBe(true);

  trigger.click();
  pointer(menu, "pointerdown", "mouse");
  ancestor.dispatchEvent(new app.window.Event("focusin", { bubbles: true }));
  expect(menu.hidden).toBe(true);

  trigger.click();
  pointer(menu.querySelector('[data-value="xcode-light"]')!, "pointerdown", "mouse", 7, 2);
  ancestor.dispatchEvent(new app.window.Event("focusin", { bubbles: true }));
  expect(menu.hidden).toBe(true);

  trigger.click();
  const mouseTarget = menu.querySelector<HTMLButtonElement>('[data-value="xcode-light"]')!;
  pointer(mouseTarget, "pointerdown", "mouse");
  ancestor.dispatchEvent(new app.window.Event("focusin", { bubbles: true }));
  expect(menu.hidden).toBe(false);
  pointer(mouseTarget, "pointerup", "mouse");
  mouseTarget.click();
  expect(menu.hidden).toBe(true);
  expect(root.querySelector(".ui-select-label")?.textContent).toBe("Xcode Light");

  trigger.click();
  pointer(menu.querySelector('[data-value="parang-light"]')!, "pointerdown", "mouse");
  pointer(menu, "pointerup", "mouse");
  await new Promise((resolve) => setTimeout(resolve, 550));
  ancestor.dispatchEvent(new app.window.Event("focusin", { bubbles: true }));
  expect(menu.hidden).toBe(true);

  trigger.click();
  pointer(menu.querySelector('[data-value="parang-light"]')!, "pointerdown", "mouse");
  focusOutside();
  expect(menu.hidden).toBe(true);

  trigger.click();
  pointer(menu.querySelector('[data-value="parang-light"]')!, "pointerdown");
  const escapeKey = new app.window.Event("keydown", { bubbles: true, cancelable: true });
  Object.defineProperty(escapeKey, "key", { value: "Escape" });
  menu.dispatchEvent(escapeKey);
  expect(menu.hidden).toBe(true);
  expect(app.document.activeElement).toBe(trigger);

  trigger.click();
  pointer(menu.querySelector('[data-value="parang-light"]')!, "pointerdown");
  const tab = new app.window.Event("keydown", { bubbles: true, cancelable: true });
  Object.defineProperty(tab, "key", { value: "Tab" });
  menu.dispatchEvent(tab);
  expect(menu.hidden).toBe(true);

  for (const key of ["Tab", "Escape"]) {
    trigger.click();
    pointer(menu.querySelector('[data-value="parang-light"]')!, "pointerdown");
    pointer(menu, "pointercancel");
    const event = new app.window.Event("keydown", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "key", { value: key });
    menu.dispatchEvent(event);
    expect(menu.hidden).toBe(true);
  }
  trigger.click();
  const mouseOption = menu.querySelector<HTMLButtonElement>('[data-value="parang-light"]')!;
  pointer(mouseOption, "pointerdown", "mouse");
  mouseOption.click();
  expect(root.querySelector(".ui-select-label")?.textContent).toBe("Parang Light");
  expect(menu.hidden).toBe(true);
});

test("dashboard select fits the sticky header and a panned, shrinking visual viewport", async () => {
  const { app, light: trigger, dark } = await paletteSelects();
  const root = trigger.closest<HTMLElement>(".ui-select")!;
  const menu = root.querySelector<HTMLElement>(".ui-select-menu")!;
  const header = app.document.querySelector<HTMLElement>(".topbar")!;
  const viewport = Object.assign(new EventTarget(), { offsetTop: 40, offsetLeft: 120, height: 210, width: 166 });
  const originalViewport = Object.getOwnPropertyDescriptor(app.window, "visualViewport");
  Object.defineProperty(app.window, "visualViewport", { configurable: true, value: viewport });
  const rootRect = { top: 171, bottom: 211, left: 230, width: 180 };
  Object.defineProperty(header, "getBoundingClientRect", { value: () => ({ bottom: 100, height: 100 }) });
  for (const node of [trigger, root]) Object.defineProperty(node, "getBoundingClientRect", { value: () => rootRect });
  const menuHeight = () => Math.min(82, Number.parseFloat(menu.style.maxHeight) || 82);
  Object.defineProperties(menu, {
    scrollHeight: { value: 80 },
    clientTop: { value: 1 },
    clientHeight: { get: () => menuHeight() - 2 },
    getBoundingClientRect: {
      value: () => {
        const height = menuHeight();
        const top =
          menu.dataset.side === "up"
            ? rootRect.bottom - Number.parseFloat(menu.style.bottom) - height
            : rootRect.top + Number.parseFloat(menu.style.top);
        return { top, bottom: top + height, height };
      },
    },
  });

  try {
    trigger.click();
    expect(menu.dataset.side).toBe("up");
    expect(menu.style.maxHeight).toBe("59px");
    expect(menu.style.left).toBe("-102px");
    expect(menu.style.width).toBe("150px");
    expect(menu.getBoundingClientRect().top).toBe(108);

    menu.scrollTop = 0;
    const options = [...menu.querySelectorAll<HTMLElement>("[role=option]")];
    for (const [index, option] of options.entries()) {
      Object.defineProperty(option, "getBoundingClientRect", {
        value: () => {
          const top = menu.getBoundingClientRect().top + 5 + index * 36 - menu.scrollTop;
          return { top, bottom: top + 36, height: 36 };
        },
      });
    }
    const end = new app.window.Event("keydown", { bubbles: true, cancelable: true });
    Object.defineProperty(end, "key", { value: "End" });
    options[0]!.dispatchEvent(end);
    expect(app.document.activeElement).toBe(options[1]!);
    expect(menu.scrollTop).toBe(19);

    viewport.offsetTop = 150;
    viewport.height = 108;
    viewport.dispatchEvent(new Event("resize"));
    expect(menu.style.maxHeight).toBe("92px");
    expect(menu.getBoundingClientRect().bottom).toBe(250);
    expect(menu.getBoundingClientRect().top).toBeGreaterThanOrEqual(158);
    expect(app.document.activeElement).toBe(options[1]!);

    dark.click();
    expect(menu.hidden).toBe(true);
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
  } finally {
    app.document.body.dispatchEvent(new app.window.Event("pointerdown", { bubbles: true }));
    if (originalViewport) Object.defineProperty(app.window, "visualViewport", originalViewport);
    else Reflect.deleteProperty(app.window, "visualViewport");
  }
});
