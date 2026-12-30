import { fetchRequestHandler } from "@trpc/server/adapters/fetch";
import { readSession } from "@/lib/session";
import { appRouter } from "@/lib/trpc-server";

function handler(req: Request) {
  return fetchRequestHandler({
    endpoint: "/api/trpc",
    req,
    router: appRouter,
    onError: ({ path, error }) => {
      console.error(path, error);
    },
    createContext: async () => {
      return { claims: await readSession(req.headers.get("cookie")) };
    },
  });
}

export { handler as GET, handler as POST };
