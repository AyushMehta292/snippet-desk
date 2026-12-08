import { NextResponse, type NextRequest } from "next/server";

// Sessions slide on the server (30 days from last use). Re-issue the cookie on page loads so the browser
// keeps it as long as the server-side session lives. This does not authenticate anything by itself.
export function proxy(request: NextRequest) {
  const response = NextResponse.next();
  const token = request.cookies.get("session")?.value;
  if (token) {
    response.cookies.set("session", token, {
      httpOnly: true,
      sameSite: "lax",
      secure: process.env.NODE_ENV === "production",
      path: "/",
      maxAge: 60 * 60 * 24 * 30,
    });
  }
  return response;
}

export const config = {
  matcher: ["/snippets", "/control", "/settings"],
};
