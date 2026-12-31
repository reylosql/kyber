import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { Suspense } from "react";
import { Callsheet, CallsheetSkeleton } from "@/components/callsheet";
import { COOKIE, verifySession } from "@/lib/session";

export default function Page() {
  return (
    <Suspense fallback={<CallsheetSkeleton />}>
      <SignedIn />
    </Suspense>
  );
}

async function SignedIn() {
  const jar = await cookies();
  const claims = await verifySession(jar.get(COOKIE)?.value);
  if (!claims) redirect("/sign-in");
  return <Callsheet me={claims.sub} />;
}
