/** The pending sign-in of the Ougi app (feature 34): the only `next` the sign-in form follows. */
const deviceNext = /^\/api\/auth\/device\/[A-Za-z0-9_-]{43}$/;

/** `?next=` of the current page when it returns to a pending app sign-in, otherwise null. */
export function deviceLoginNext(search: string) {
  const next = new URLSearchParams(search).get("next");
  return next && deviceNext.test(next) ? next : null;
}
