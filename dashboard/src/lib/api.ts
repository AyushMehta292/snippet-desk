type Handler<Args extends unknown[]> = (request: Request, ...args: Args) => Promise<Response>;

// Turns unexpected throws (database hiccups, bad driver input) into a clean JSON 500
// instead of a Next.js HTML error page, and keeps details out of the response.
export function withJsonErrors<Args extends unknown[]>(handler: Handler<Args>): Handler<Args> {
  return async (request, ...args) => {
    try {
      return await handler(request, ...args);
    } catch (error) {
      console.error(`${request.method} ${new URL(request.url).pathname} failed`, error);
      return Response.json({ error: "Something went wrong. Please try again." }, { status: 500 });
    }
  };
}
