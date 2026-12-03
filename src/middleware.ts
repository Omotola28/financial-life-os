import { NextResponse, type NextRequest } from "next/server";

/**
 * Cheap first gate: no session cookie → login page.
 * The real check (session exists, not expired) happens on the server in requireUser()
 * on every page, server action and route handler.
 */
// /api/cron checks CRON_SECRET itself (the scheduler has no session cookie).
const PUBLIC = ["/login", "/setup", "/api/cron"];

export function middleware(req: NextRequest) {
  const { pathname } = req.nextUrl;
  if (PUBLIC.some((p) => pathname === p || pathname.startsWith(`${p}/`))) return NextResponse.next();
  if (!req.cookies.get("flos_session")?.value) {
    const url = req.nextUrl.clone();
    url.pathname = "/login";
    url.search = "";
    return NextResponse.redirect(url);
  }
  return NextResponse.next();
}

export const config = { matcher: ["/((?!_next/static|_next/image|favicon.ico).*)"] };
