import type { InboxDO } from "./inbox-do.js";

declare global {
  namespace Cloudflare {
    interface Env {
      INBOX: DurableObjectNamespace<InboxDO>;
      ADMIN_TOKEN: string;
      CONSUMER_CREDENTIAL: string;
      ENCRYPTION_KEY: string;
      DEPLOY_ID: string;
    }
  }
}
