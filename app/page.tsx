import { chatGPTSignInPath, getChatGPTUser } from "./chatgpt-auth";
import SiteWorkbench from "./site-workbench";

export const dynamic = "force-dynamic";

export default async function Home() {
  const user = await getChatGPTUser();
  const draftScope = user
    ? Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(user.userId))),
        byte => byte.toString(16).padStart(2, "0")).join("")
    : "guest";
  return <SiteWorkbench key={draftScope} draftScope={draftScope} signInHref={chatGPTSignInPath("/")} signedIn={Boolean(user)} />;
}
