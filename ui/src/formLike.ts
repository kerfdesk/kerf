// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// What a tab has kept of a form (src/kept.ts) is taken back only when it is a whole form of today: every field there, of its kind, and a choice one of
// those the form knows. A KERF updated between two loads of the page may have written another one. No DOM and no React in here (tests/form-whole.test.mjs).

type Check = readonly unknown[] | ((value: unknown) => boolean);

/** The text of a field, as typed. Longer than this was not typed into one. */
const TEXT_MAX = 40;
export const isText = (value: unknown): value is string => typeof value === "string" && value.length <= TEXT_MAX;
export const isOn = (value: unknown): value is boolean => typeof value === "boolean";
export const isCount = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
export const isOneOf =
  <T>(...values: T[]) =>
  (value: unknown): value is T =>
    values.includes(value as T);

const isForm = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Whether a value is a form like `example`. `checks` says more of a field by its path (`stopDraft.mode`): the values it may have, or a check of its own;
 * a path the example has no field for may be left out. A field nobody knows makes it another form.
 */
export function formLike<T extends object>(example: T, checks: Record<string, Check> = {}): (value: unknown) => value is T {
  const same = (value: unknown, like: unknown, path: string): boolean => {
    const check = checks[path];
    if (check) return typeof check === "function" ? check(value) : check.includes(value);
    if (isForm(like)) {
      if (!isForm(value)) return false;
      const at = (field: string) => (path === "" ? field : `${path}.${field}`);
      return Object.keys(like).every((field) => field in value && same(value[field], like[field], at(field))) && Object.keys(value).every((field) => field in like || (at(field) in checks && same(value[field], undefined, at(field))));
    }
    if (typeof like === "string") return isText(value);
    if (typeof like === "number") return isCount(value);
    return typeof like === "boolean" && isOn(value);
  };
  return (value: unknown): value is T => same(value, example, "");
}

const isRung = formLike({ distance: "", share: "" });
const isLadder = (value: unknown): boolean => Array.isArray(value) && value.length <= 20 && value.every((rung) => isRung(rung));

/** The checks of an exchange stop's draft that stands at `path` in a form (src/components/stops.tsx). */
export const stopChecks = (path = "stopDraft"): Record<string, Check> => {
  const at = path === "" ? "" : `${path}.`;
  return { [`${at}mode`]: ["pct", "px"], [`${at}tpMode`]: ["pct", "ladder"], [`${at}ladder`]: isLadder };
};
