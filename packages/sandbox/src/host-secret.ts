// What DevOS's host services share about secrets (M3.4-c3-b-3b, S6-c2-b-3b): a secret is read from its file at the moment
// of use, and a project's repo is reached with the token in git's environment only.
import { constants } from "node:fs";
import { open } from "node:fs/promises";

const MAX_SECRET = 4096;
/** One secret from its file: a regular file (no link) of the service's own user, closed to others, one line. A new one applies at once. */
export async function readSecret(file: string): Promise<string> {
  const f = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const st = await f.stat();
    if (!st.isFile() || st.uid !== process.getuid?.() || st.size > MAX_SECRET || (st.mode & 0o077) !== 0) throw new Error("secret-refused");
    return (await f.readFile("latin1")).replace(/\r?\n$/, "");
  } finally { await f.close(); }
}

/** A GitHub token. Nothing else may reach the header below: a second line there would be a header of its own. */
export function checkToken(token: string): string {
  if (!/^[A-Za-z0-9_]{20,500}$/.test(token)) throw new Error("secret-refused");
  return token;
}

/** M2.4 makes every project's repository `<owner>/devos-<slug>`. The token travels in the environment, never in the address. */
export function githubRemote(o: { owner: string; token: () => Promise<string> }): (slug: string) => Promise<{ url: string; env: Record<string, string> }> {
  return async (slug) => ({
    url: `https://github.com/${o.owner}/devos-${slug}.git`,
    env: { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader", GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${checkToken(await o.token())}`).toString("base64")}` },
  });
}
