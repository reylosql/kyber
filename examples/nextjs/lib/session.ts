import { jwtVerify, SignJWT } from "jose";
import { sql } from "./sql.ts";

export const COOKIE = "callsheet_session";

/** How long a sign-in lasts. */
export const SESSION_SECONDS = 60 * 60 * 12;

const secret = new TextEncoder().encode(process.env.SESSION_SECRET);

export type Claims = { sub: string; exp: number };

export async function signSession(personId: string) {
  return new SignJWT()
    .setProtectedHeader({ alg: "HS256" })
    .setSubject(personId)
    .setIssuedAt()
    .setExpirationTime(`${SESSION_SECONDS}s`)
    .sign(secret);
}

/** The claims in a session token, or null where it is missing, forged or out of date. */
export async function verifySession(token: string | undefined): Promise<Claims | null> {
  if (!token) return null;
  try {
    const { payload } = await jwtVerify(token, secret, { algorithms: ["HS256"] });
    if (!payload.sub || !payload.exp) return null;
    return { sub: payload.sub, exp: payload.exp };
  } catch {
    return null;
  }
}

/** The claims in a `Cookie` header, for a route handler, tRPC and the WebSocket server alike. */
export async function readSession(header: string | null | undefined) {
  const cookies = (header ?? "").split(/;\s*/);
  const mine = cookies.find((cookie) => cookie.startsWith(`${COOKIE}=`));
  return verifySession(mine?.slice(COOKIE.length + 1));
}

/** `sql` as the person signed in: row-level security applies, and live queries end when the session does. */
export function asPerson(claims: Claims) {
  return sql.as({
    role: "authenticated",
    settings: { "request.jwt.claims": JSON.stringify({ sub: claims.sub }) },
    expiresAt: claims.exp,
  });
}
