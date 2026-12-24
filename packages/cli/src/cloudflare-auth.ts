/**
 * Cloudflare auth for commands that run without a prompt: the commands that write
 * inbox definitions, which need Cloudflare only to converge the Cron Trigger
 * (cli.md §4.2). `pulse setup` / `pulse deploy` keep the interactive `resolveAuth`.
 *
 * Diagnostics go to stderr only: such a command's stdout carries its result.
 */
import { err, ok, type Result } from "neverthrow";
import { readWranglerToken } from "./cloudflare.js";

export type AuthMethod = "wrangler" | "env";

export type ResolvedAuth = { apiToken: string; accountId: string; method: AuthMethod };

export type SavedAuth = { method?: AuthMethod | undefined; accountId?: string | undefined };

export type CloudflareAuthError = { message: string };

const note = (message: string): void => {
  process.stderr.write(`  ${message}\n`);
};

/**
 * The profile's saved method first (wrangler's login state, or the environment),
 * then `CLOUDFLARE_API_TOKEN` with `CLOUDFLARE_ACCOUNT_ID` or the saved account.
 * Never prompts, whether or not stdin is a TTY.
 */
export const resolveAuthNonInteractive = async (
  saved: SavedAuth,
): Promise<Result<ResolvedAuth, CloudflareAuthError>> => {
  if (saved.method === "wrangler" && saved.accountId !== undefined) {
    const token = await readWranglerToken();
    if (token !== null) {
      note("Using wrangler login credentials per saved settings");
      return ok({ apiToken: token, accountId: saved.accountId, method: "wrangler" });
    }
    note("wrangler login credentials are not available; trying CLOUDFLARE_API_TOKEN");
  }

  const envToken = process.env["CLOUDFLARE_API_TOKEN"] || undefined;
  const accountId = process.env["CLOUDFLARE_ACCOUNT_ID"] || saved.accountId;
  if (envToken !== undefined && accountId !== undefined) {
    note("Using CLOUDFLARE_API_TOKEN");
    return ok({ apiToken: envToken, accountId, method: "env" });
  }

  return err({
    message:
      "No Cloudflare credentials are available without a prompt: log in with `wrangler login`, " +
      "or set CLOUDFLARE_API_TOKEN (and CLOUDFLARE_ACCOUNT_ID when the profile has no account)",
  });
};
