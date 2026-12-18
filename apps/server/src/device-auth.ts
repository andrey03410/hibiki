import { createHash, randomBytes } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import type { Db } from "./db";
import { digest, type AuthService } from "./auth";
import { HttpError, invariant } from "./errors";
import { kanameEnabled, ownerAccess } from "./kaname";

/**
 * Sign-in of the Ougi mobile app (feature 34, Ougi T03): an OAuth-like code flow with PKCE S256
 * on top of the site's own sign-in. The app gets a personal token of kind "device".
 */
export const DEVICE_REDIRECT = "ougi://auth";
/** Path the site and the Kaname callback may return to after sign-in; the id is 32 random bytes. */
export const DEVICE_NEXT = /^\/api\/auth\/device\/[A-Za-z0-9_-]{43}$/;
const pendingTtlMs = 5 * 60_000;
const codeTtlMs = 2 * 60_000;
const maxEntries = 5000;

interface PendingLogin { challenge: string; state: string; name: string; expires: number; codeKey?: string }
interface IssuedCode { pendingId: string; userId: string; challenge: string; name: string; expires: number }

const startQuery = z.object({
  challenge: z.string().regex(/^[A-Za-z0-9_-]{43,128}$/),
  state: z.string().min(1).max(200).regex(/^[\x21-\x7e]+$/),
  name: z.string().max(100).optional(),
  redirect: z.literal(DEVICE_REDIRECT).default(DEVICE_REDIRECT),
}).strict();
const exchangeBody = z.object({
  code: z.string().min(1).max(200),
  // RFC 7636 §4.1: 43–128 unreserved characters.
  verifier: z.string().regex(/^[A-Za-z0-9._~-]{43,128}$/),
}).strict();

export const s256 = (verifier: string) => createHash("sha256").update(verifier).digest("base64url");
const cleanName = (name?: string) => (name ?? "").replace(/[\x00-\x1f\x7f]/g, " ").trim().slice(0, 100) || "Ougi";
const escapeHtml = (value: string) =>
  value.replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

function page(reply: FastifyReply, status: number, title: string, text: string, link?: { href: string; label: string }) {
  const body = `<!doctype html><html lang="ru"><head><meta charset="utf-8">` +
    `<meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)}</title>` +
    `<style>body{font:16px/1.5 system-ui,sans-serif;margin:0;display:grid;place-items:center;min-height:100vh;` +
    `background:#f6f3ee;color:#24211d}main{max-width:26rem;padding:1.5rem}a{display:inline-block;margin-top:1rem;` +
    `padding:.75rem 1.25rem;border-radius:999px;background:#24211d;color:#fff;text-decoration:none}</style></head>` +
    `<body><main><h1>${escapeHtml(title)}</h1><p>${escapeHtml(text)}</p>` +
    (link ? `<a href="${escapeHtml(link.href)}">${escapeHtml(link.label)}</a>` : "") +
    `</main></body></html>`;
  return reply.code(status)
    .header("cache-control", "no-store")
    .header("referrer-policy", "no-referrer")
    .header("content-security-policy", "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'")
    .type("text/html; charset=utf-8")
    .send(body);
}

export class DeviceLogins {
  readonly pending = new Map<string, PendingLogin>();
  /** Keyed by sha256 of the code: the raw code exists only in the redirect to the app. */
  readonly codes = new Map<string, IssuedCode>();
  private sweep(now = Date.now()) {
    for (const [id, value] of this.pending) if (value.expires < now) this.pending.delete(id);
    for (const [id, value] of this.codes) if (value.expires < now) this.codes.delete(id);
  }
  start(input: { challenge: string; state: string; name?: string }) {
    this.sweep();
    invariant(this.pending.size < maxEntries, 429, "login_busy", "Слишком много попыток входа");
    const id = randomBytes(32).toString("base64url");
    this.pending.set(id, { challenge: input.challenge, state: input.state, name: cleanName(input.name), expires: Date.now() + pendingTtlMs });
    return id;
  }
  find(id: string) {
    const login = this.pending.get(id);
    return login && login.expires >= Date.now() ? login : undefined;
  }
  /**
   * Issues a one-time code of a pending request for the signed-in user. A browser may refuse to open
   * the app scheme without a tap, so the request stays until the exchange: a repeated visit (the
   * site's «Открыть Ougi» button) issues a fresh code and invalidates the previous one.
   */
  issue(id: string, userId: string) {
    const login = this.find(id);
    invariant(login, 400, "device_login_expired", "Вход устарел");
    if (login.codeKey) this.codes.delete(login.codeKey);
    this.sweep();
    invariant(this.codes.size < maxEntries, 429, "login_busy", "Слишком много попыток входа");
    const code = randomBytes(32).toString("base64url");
    login.codeKey = digest(code);
    this.codes.set(login.codeKey, { pendingId: id, userId, challenge: login.challenge, name: login.name,
      expires: Math.min(Date.now() + codeTtlMs, login.expires + codeTtlMs) });
    return { code, state: login.state };
  }
  /** Single use: the code is gone after any attempt, right or wrong; a successful one ends the request. */
  redeem(code: string, verifier: string) {
    const key = digest(code);
    const issued = this.codes.get(key);
    this.codes.delete(key);
    if (!issued || issued.expires < Date.now() || s256(verifier) !== issued.challenge)
      throw new HttpError(400, "invalid_grant", "Код входа неверен или устарел. Начните вход в приложении заново.");
    this.pending.delete(issued.pendingId);
    return issued;
  }
}

const browserSession = (request: FastifyRequest) =>
  Boolean(request.user && !request.headers.authorization && request.cookies.hibiki_session);

export function registerDeviceAuth(app: FastifyInstance, db: Db, auth: AuthService, logins = new DeviceLogins()) {
  app.get("/api/auth/device", async (request, reply) => {
    const input = startQuery.safeParse(request.query);
    if (!input.success)
      return page(reply, 400, "Не удалось начать вход",
        "Ссылка входа повреждена. Вернитесь в приложение и начните вход заново.");
    const id = logins.start(input.data);
    return reply.header("cache-control", "no-store").redirect(`/api/auth/device/${id}`);
  });

  app.get("/api/auth/device/:id", async (request, reply) => {
    const { id } = z.object({ id: z.string() }).parse(request.params);
    if (!/^[A-Za-z0-9_-]{43}$/.test(id) || !logins.find(id))
      return page(reply, 400, "Вход устарел", "Вернитесь в приложение и начните вход заново.");
    if (!browserSession(request)) {
      const next = `/api/auth/device/${id}`;
      reply.header("cache-control", "no-store");
      return reply.redirect(kanameEnabled()
        ? `/api/auth/kaname/login?next=${encodeURIComponent(next)}`
        : `/?next=${encodeURIComponent(next)}`);
    }
    const { code, state } = logins.issue(id, request.user!.id);
    const target = `${DEVICE_REDIRECT}?${new URLSearchParams({ code, state })}`;
    reply.header("location", target);
    // Some browsers do not follow a redirect to an app scheme: the page keeps a link to it.
    return page(reply, 302, "Возвращаемся в приложение", "Если приложение не открылось само, нажмите кнопку.",
      { href: target, label: "Открыть Ougi" });
  });

  app.post("/api/auth/device/token", async (request, reply) => {
    reply.header("cache-control", "no-store");
    const input = exchangeBody.safeParse(request.body);
    if (!input.success) throw new HttpError(400, "invalid_grant", "Код входа неверен или устарел. Начните вход в приложении заново.");
    const issued = logins.redeem(input.data.code, input.data.verifier);
    const user = await db.user.findUnique({ where: { id: issued.userId }, select: { id: true, login: true, suspended: true } });
    invariant(user && !user.suspended, 400, "invalid_grant", "Аккаунт недоступен");
    // Central access is checked again: a suspension between sign-in and exchange closes it.
    await ownerAccess(db, user.id);
    const token = await auth.createToken(user.id, issued.name, "device");
    return { token: token.token, user: { id: user.id, login: user.login } };
  });

  app.post("/api/auth/device/logout", async (request, reply) => {
    reply.header("cache-control", "no-store");
    const header = request.headers.authorization;
    const owner = await auth.tokenOwner(header?.startsWith("Bearer ") ? header.slice(7) : undefined);
    invariant(owner, 401, "unauthorized", "Нужен токен устройства");
    invariant(owner.kind === "device", 403, "device_token_required", "Выход доступен только токену устройства");
    await db.apiToken.deleteMany({ where: { id: owner.tokenId, userId: owner.user.id, kind: "device" } });
    return { ok: true };
  });
  return logins;
}
