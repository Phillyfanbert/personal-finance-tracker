// ============================================================================
// The blue dot beside a page's name: is there something on it this person has
// not looked at yet?
//
// Pure logic only, no DOM and no storage. Everything worth a dot is a KEY, a
// short string that changes when there is something new (a recap's date, a
// report's month, a budget passing a level). app.js remembers the keys whose
// card has been on screen, and a key it has not remembered lights the dot.
//
// Log's dot does not work this way. It means something is unfinished, so it
// stays until that is dealt with, however often it has been looked at.
// ============================================================================

export const unseenKeys = (keys, seen) => keys.filter((k) => !seen.includes(k));

// Newest last, and only the newest kept, so the list cannot grow for ever.
export const SEEN_KEPT = 60;
export function rememberSeen(keys, seen) {
  if (!unseenKeys(keys, seen).length) return seen;
  return [...seen.filter((k) => !keys.includes(k)), ...keys].slice(-SEEN_KEPT);
}

// One key as a budget gets close to its limit and another once it is over, so
// each is pointed out once a month. A budget that is over also counts as having
// been close: money back that takes it from over to close is good news, and
// must not light the dot again.
export const budgetKeys = (statuses, month) => statuses.filter((s) => s.warn).flatMap((s) =>
  [`${month}:${s.category}:close`, ...(s.over ? [`${month}:${s.category}:over`] : [])]);

// The date is in the key, so a goal given a new date that also passes is news.
export const goalKeys = (goals) => goals.filter((g) => g.overdue).map((g) => `${g.id}:${g.targetDate}`);
