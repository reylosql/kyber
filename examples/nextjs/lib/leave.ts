import { signOut } from "./actions";

/**
 * Signs out and loads the sign-in page afresh. The live connections and their rows belong to the
 * page, so moving to it in the router would keep them for whoever signs in next.
 */
export async function leave() {
  await signOut();
  window.location.replace("/sign-in");
}
