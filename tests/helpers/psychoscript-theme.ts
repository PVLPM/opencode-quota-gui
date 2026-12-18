/**
 * A stand-in for the host `Theme` the chart palettes resolve through.
 *
 * `Theme.Resolve` is the only member the palettes read, so the fake answers from a
 * table a test can move between frames and records every token it was asked — that
 * record is how "one snapshot, one pass" is checked rather than assumed.
 * `Theme.Changed` is the signal harness the data layer's tests use, so a change is
 * fired synchronously and no frame is waited on.
 *
 * The answers are 1.4.0's own dark values (`74e8fcfd:src/ui/styles.css:17-25`)
 * for seven of the ten. The other three were never hexes in that block: 1.4.0 drew
 * its grids in the host's `--border-weaker-base` (`:1276`, `:1506`), and named
 * `--qg-warning` and `--qg-success` as the host's `--icon-warning-base` and
 * `--icon-success-base` (`:31`, `:34`). So `border-weak`, `status-success` and
 * `status-warning` carry stand-in values here — plausible inks for the fake, not
 * 1.4.0's. The seven that do come from the stylesheet keep a test's arithmetic —
 * the mixed stage, above all — readable against it.
 */
import { createSignalHarness } from "./psychoscript-signals.js";

/**
 * One token table, one entry per token a chart palette resolves: the seven dark
 * inks 1.4.0's stylesheet names, plus the three stand-ins the note above explains.
 */
export function themeAnswers(): Record<string, string> {
  return {
    "bg-base": "#0a0a0aff",
    "surface-1": "#161616ff",
    "surface-3": "#292929ff",
    "text-strong": "#f0f0f0ff",
    "text-base": "#c7c7c7ff",
    "text-weak": "#969696ff",
    "border-base": "#303030ff",
    "border-weak": "#202020ff",
    "status-success": "#3fbf6fff",
    "status-warning": "#e0a100ff",
  };
}

/** The theme a change arrives with (`ThemeInfo`, `opencode.d.ts:6648-6655`). */
export const A_THEME = { id: "test", name: "Test", scheme: "light" };

export function createFakeTheme(table: Record<string, string>) {
  const changed = createSignalHarness<[typeof A_THEME]>();
  const asked: string[] = [];
  const theme = {
    Current: () => ({ id: "test", name: "Test", scheme: "dark" }),
    IsDark: () => true,
    Resolve(token: unknown): string {
      const key = String(token);
      asked.push(key);
      const answer = table[key];
      if (answer === undefined) throw new Error(`the test theme has no ${key}`);
      return answer;
    },
    Font: () => "Sans",
    Changed: changed.signal,
  };
  return { theme, changed, asked };
}
