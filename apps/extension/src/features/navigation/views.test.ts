import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { VIEWS } from "./views.js";

/**
 * Guard: no full-screen view of the panel may be added without a Back control. Every registered view except the root
 * renders <BackNavigation>, every full-screen <main> returned anywhere in the panel belongs to a registered view and
 * carries the Back control, and the hierarchy has one root and no dangling parents.
 */
const SRC = resolve(__dirname, "../..");
const sourceFiles = (directory: string): string[] => readdirSync(directory).flatMap((name) => {
  const path = join(directory, name);
  if (statSync(path).isDirectory()) return sourceFiles(path);
  return /\.tsx$/.test(name) && !/\.test\.tsx$/.test(name) ? [path] : [];
});
/** Every top-level React function component in the panel source, with its body. */
const components = new Map<string, { file: string; body: string }>();
for (const file of sourceFiles(SRC)) {
  const text = readFileSync(file, "utf8");
  const starts = [...text.matchAll(/^(?:export )?function ([A-Z]\w*)\(/gm)];
  starts.forEach((match, index) => components.set(match[1]!, { file: relative(SRC, file), body: text.slice(match.index, starts[index + 1]?.index ?? text.length) }));
}
const ROOT = VIEWS.find(({ parent }) => parent === null)!;

describe("navigation guard: every screen below Clients has a Back control", () => {
  it("has exactly one root (Clients) and every parent exists", () => {
    expect(VIEWS.filter(({ parent }) => parent === null).map(({ id }) => id)).toEqual(["clients"]);
    const ids = new Set<string>(VIEWS.map(({ id }) => id));
    for (const view of VIEWS) if (view.parent) expect(ids.has(view.parent), `${view.id} → ${view.parent}`).toBe(true);
  });

  it("every registered non-root view renders <BackNavigation>", () => {
    for (const view of VIEWS.filter(({ parent }) => parent !== null)) {
      const component = components.get(view.component);
      expect(component, `${view.id}: component ${view.component} not found`).toBeDefined();
      expect(component!.body, `${view.id} (${view.component} in ${component!.file}) has no BackNavigation`).toMatch(/<BackNavigation\b/);
    }
  });

  it("every full-screen <main> in the panel belongs to a registered view and shows the Back control", () => {
    const registered = new Set<string>(VIEWS.map(({ component }) => component));
    for (const [name, { file, body }] of components) {
      const screens = body.split(/(?=return <main\b)/).slice(1);
      if (screens.length === 0) continue;
      expect(registered.has(name), `${name} (${file}) renders a full screen but is not registered in VIEWS`).toBe(true);
      if (name === ROOT.component) continue;
      for (const screen of screens) {
        const thisScreen = screen.split(/\n\s*(?:if \(|return )/)[0]!;
        expect(thisScreen, `${name} (${file}) returns a <main> without its Back control`).toMatch(/<BackNavigation\b|\{backNavigation\}/);
      }
    }
  });
});

describe("Back control layout (macOS and Windows Chrome, narrow and wide side panel)", () => {
  const css = readFileSync(join(SRC, "styles.css"), "utf8");
  const rules = [...css.matchAll(/([^{}]*\.back-navigation[^{}]*)\{([^}]*)\}/g)].map(([, selector, body]) => ({ selector: selector!.trim(), body: body! }));
  it("sits in the normal flow at the top-left: never fixed, absolute or sticky, so it cannot overlap titles", () => {
    expect(rules.length).toBeGreaterThan(0);
    for (const { body } of rules) expect(body).not.toMatch(/position\s*:\s*(fixed|absolute|sticky)/);
    expect(rules.find(({ selector }) => selector === ".back-navigation")?.body).toMatch(/display:\s*flex/);
  });
  it("wraps a long parent name instead of forcing horizontal scroll, and keeps the existing green text-button look", () => {
    expect(rules.find(({ selector }) => selector.includes(".text-button"))?.body).toMatch(/overflow-wrap:\s*anywhere/);
    for (const { body } of rules) expect(body).not.toMatch(/(?:^|;)\s*(color|font|background|width)\s*:/);
    expect(css).toMatch(/\.text-button \{[^}]*color: #245d48/);
  });
});
