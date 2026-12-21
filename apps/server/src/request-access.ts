import type { FastifyReply, FastifyRequest } from "fastify";
import type { TokenKind } from "./auth";
import { invariant } from "./errors";

declare module "fastify" {
  interface FastifyRequest {
    /**
     * Credential of a Bearer request (set in onRequest): a personal token of Hibiki by its kind or
     * "app", the Kaname access token of the Ougi app (feature 35); null for a browser session.
     */
    tokenKind: TokenKind | "app" | null;
  }
}

/** The owner in a browser: a session cookie and no Authorization header. */
export const browserSession = (request: FastifyRequest) =>
  Boolean(request.user && !request.headers.authorization && request.cookies?.hibiki_session);

/**
 * The owner personally: a browser session or the Ougi app with its device token (feature 34).
 * Agent (MCP) tokens stay restricted: browser-only jobs, notes, history and the like are hidden from them.
 */
export const personalAccess = (request: FastifyRequest) =>
  browserSession(request) || Boolean(request.user && (request.tokenKind === "device" || request.tokenKind === "app"));

/** Owner id of a personal request (site or Ougi app); an agent token gets 403. */
export function personalOwner(request: FastifyRequest, reply?: FastifyReply) {
  reply?.header("Cache-Control", "private, no-store");
  invariant(request.user, 401, "unauthorized", "Войдите в Hibiki");
  invariant(personalAccess(request), 403, "browser_session_required", "Доступно в интерфейсе Hibiki и приложении Ougi");
  return request.user.id;
}

/**
 * Owner id of a browser session only. Managing sign-in itself stays in the browser: issuing and
 * revoking tokens and approving a device (a token must not mint tokens).
 */
export function browserOnlyOwner(request: FastifyRequest, reply?: FastifyReply) {
  reply?.header("Cache-Control", "private, no-store");
  invariant(!request.headers.authorization, 403, "browser_session_required", "Войдите в Hibiki через браузер");
  invariant(browserSession(request), 401, "unauthorized", "Войдите в Hibiki");
  return request.user!.id;
}
