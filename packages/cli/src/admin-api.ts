/**
 * Client for the admin API's inbox definition and schedule endpoints (api.md §4,
 * cli.md §4). Every call returns a `ResultAsync` and never exits the process: the
 * command decides the exit code (`pulse inbox diff` uses 2 where the rest use 1).
 *
 * The admin token goes in the Authorization header only, never in the URL
 * (security.md §5).
 */
import { err, ok, ResultAsync, type Result } from "neverthrow";
import type { z } from "zod";
import {
  AdminStatusResponseSchema,
  ApiErrorResponseSchema,
  DeleteInboxDefinitionResponseSchema,
  InboxDefinitionListResponseSchema,
  InboxDefinitionResponseSchema,
  PutInboxDefinitionResponseSchema,
  ScheduleTriggerResponseSchema,
  type DeleteInboxDefinitionResponse,
  type InboxDefinitionListResponse,
  type InboxDefinitionResponse,
  type PutInboxDefinitionRequest,
  type PutInboxDefinitionResponse,
  type ScheduleTriggerResponse,
} from "@pulse/shared";
import type { Config } from "./config.js";

/**
 * Why an admin API call failed. CLI-side kinds, not wire codes: `no_admin_token`,
 * `outdated_worker` and `failed` never come from the Worker. `message` is ready to
 * print and names the fix where there is one.
 */
export type AdminApiErrorCode =
  | "no_admin_token"
  | "unauthorized"
  | "outdated_worker"
  | "not_found"
  | "conflict"
  | "invalid_request"
  | "failed";

export type AdminApiError = { code: AdminApiErrorCode; message: string };

export type AdminClient = {
  listInboxDefinitions: () => ResultAsync<InboxDefinitionListResponse, AdminApiError>;
  getInboxDefinition: (inbox: string) => ResultAsync<InboxDefinitionResponse, AdminApiError>;
  putInboxDefinition: (
    inbox: string,
    body: PutInboxDefinitionRequest,
  ) => ResultAsync<PutInboxDefinitionResponse, AdminApiError>;
  deleteInboxDefinition: (
    inbox: string,
  ) => ResultAsync<DeleteInboxDefinitionResponse, AdminApiError>;
  triggerSchedule: (
    inbox: string,
    schedule: string,
  ) => ResultAsync<ScheduleTriggerResponse, AdminApiError>;
};

// A 5xx from the Cloudflare edge is a whole HTML page; quote only the start
const MAX_ERROR_DETAIL = 200;

type Reply = { status: number; text: string };

const parseJson = (text: string): unknown => {
  try {
    // try-ok: a body that is not JSON is an unexpected response, answered below
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

const failed = (message: string): AdminApiError => ({ code: "failed", message });

// The response envelopes are read with unknown top-level keys ignored, so a Worker
// that adds a field does not break an older CLI (whose advice would otherwise be a
// `pulse deploy` that rolls the Worker back). The definitions inside stay strict:
// `pulse inbox update` writes back what it read and must not drop a field it does
// not know.
const StatusSchema = AdminStatusResponseSchema.strip();
const ErrorBodySchema = ApiErrorResponseSchema.strip();
const ListSchema = InboxDefinitionListResponseSchema.strip();
const DefinitionSchema = InboxDefinitionResponseSchema.strip();
const PutSchema = PutInboxDefinitionResponseSchema.strip();
const DeleteSchema = DeleteInboxDefinitionResponseSchema.strip();
const TriggerSchema = ScheduleTriggerResponseSchema.strip();

const unexpectedResponse = (status: number): AdminApiError =>
  failed(
    `Unexpected response from the Worker (${status}): it and this CLI disagree on the admin ` +
      "API. Update the CLI, or run `pulse deploy` if the Worker is the older one.",
  );

/** Maps a non-401 failure status to its kind; the Worker's own message is kept. */
const failureFor = (reply: Reply): AdminApiError => {
  const body = ErrorBodySchema.safeParse(parseJson(reply.text));
  const message = body.success ? body.data.message : `HTTP ${reply.status}`;
  switch (reply.status) {
    case 400:
      return { code: "invalid_request", message };
    case 404:
      return { code: "not_found", message };
    case 409:
      return { code: "conflict", message };
    default:
      return failed(`HTTP ${reply.status}: ${reply.text.slice(0, MAX_ERROR_DETAIL)}`);
  }
};

export const createAdminClient = (endpoint: string, adminToken: string): AdminClient => {
  const base = endpoint.replace(/\/$/, "");
  const segment = encodeURIComponent;

  const send = (method: string, path: string, body?: unknown): ResultAsync<Reply, AdminApiError> =>
    ResultAsync.fromPromise(
      fetch(`${base}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${adminToken}`,
          ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      }).then(async (res) => ({ status: res.status, text: await res.text() })),
      (cause) =>
        failed(
          `Could not reach the Worker at ${base}: ` +
            (cause instanceof Error ? cause.message : String(cause)),
        ),
    );

  /**
   * A Worker that predates the inbox definition endpoints answers them with 401, as an
   * invalid token does (api.md §4). Only then is `GET /admin/status` read: it answers
   * an outdated Worker without `inbox_definitions`, and a bad token with 401 again.
   * Any other failure of that read says nothing about the token, so it is reported as
   * itself (cli.md §4).
   */
  const explainUnauthorized = async (): Promise<AdminApiError> => {
    const unauthorized: AdminApiError = {
      code: "unauthorized",
      message:
        `The Worker rejected the admin token (401): the profile's admin_token is not the ` +
        `one deployed at ${base}.`,
    };
    const status = await send("GET", "/admin/status");
    if (status.isErr()) return status.error;
    const reply = status.value;
    if (reply.status === 401) return unauthorized;
    if (reply.status !== 200) {
      return failed(
        `The Worker answered 401, then HTTP ${reply.status} for GET /admin/status: ` +
          reply.text.slice(0, MAX_ERROR_DETAIL),
      );
    }
    const parsed = StatusSchema.safeParse(parseJson(reply.text));
    if (!parsed.success) return unexpectedResponse(reply.status);
    if (parsed.data.inbox_definitions === true) return unauthorized;
    return {
      code: "outdated_worker",
      message:
        `The Worker at ${base} predates inbox definitions. ` +
        "Run `pulse deploy` with this version of the CLI first.",
    };
  };

  const call = <T>(
    method: string,
    path: string,
    schema: z.ZodType<T>,
    body?: unknown,
  ): ResultAsync<T, AdminApiError> =>
    new ResultAsync(
      (async (): Promise<Result<T, AdminApiError>> => {
        const sent = await send(method, path, body);
        if (sent.isErr()) return err(sent.error);
        const reply = sent.value;
        if (reply.status === 401) return err(await explainUnauthorized());
        if (reply.status < 200 || reply.status >= 300) return err(failureFor(reply));
        const parsed = schema.safeParse(parseJson(reply.text));
        return parsed.success ? ok(parsed.data) : err(unexpectedResponse(reply.status));
      })(),
    );

  return {
    listInboxDefinitions: () => call("GET", "/admin/inboxes", ListSchema),
    getInboxDefinition: (inbox) =>
      call("GET", `/admin/inboxes/${segment(inbox)}`, DefinitionSchema),
    putInboxDefinition: (inbox, body) =>
      call("PUT", `/admin/inboxes/${segment(inbox)}`, PutSchema, body),
    deleteInboxDefinition: (inbox) =>
      call("DELETE", `/admin/inboxes/${segment(inbox)}`, DeleteSchema),
    triggerSchedule: (inbox, schedule) =>
      call(
        "POST",
        `/admin/inboxes/${segment(inbox)}/schedules/${segment(schedule)}/trigger`,
        TriggerSchema,
      ),
  };
};

/** The admin client for a profile, or `no_admin_token` naming `pulse setup` (cli.md §4). */
export const adminClientFor = (config: Config): Result<AdminClient, AdminApiError> =>
  config.admin_token === undefined
    ? err({
        code: "no_admin_token",
        message:
          "This profile has no saved admin token.\n" +
          `Run \`pulse setup --name ${config.worker_name}\` first.`,
      })
    : ok(createAdminClient(config.endpoint, config.admin_token));
