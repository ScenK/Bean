import { App, ExpressAdapter, type AppOptions, type IActivityContext } from "@microsoft/teams.apps";
import type { IMessageActivity, IMessageReactionActivity } from "@microsoft/teams.api";
import type { Express } from "express";

type Logger = NonNullable<AppOptions<never>["logger"]>;

/** SDK logs: warn/error to stderr, where the host's bot supervisor (Settings → Chat bots) and
 * `main.log` read them; info/debug/trace dropped (the SDK is chatty, and stdout is Bean's own). */
export const sdkLogger: Logger = {
  debug() {}, info() {}, trace() {},
  warn: (...msg: unknown[]) => console.error("[teams-sdk] warn:", ...msg),
  error: (...msg: unknown[]) => console.error("[teams-sdk] error:", ...msg),
  log(level, ...msg) { if (level === "warn" || level === "error") sdkLogger[level](...msg); },
  child: () => sdkLogger,
};

/** The tenant an inbound activity names, when it names one. */
export function activityTenant(a: { conversation?: { tenantId?: string }; channelData?: unknown }): string | undefined {
  return a.conversation?.tenantId ?? (a.channelData as { tenant?: { id?: string } } | undefined)?.tenant?.id;
}

export interface TeamsAppConfig { botAppId: string; botAppPassword: string; tenantId: string }

/** The SDK app on Bean's own Express app. `app.initialize()` registers `POST /api/messages`
 * (JWT-validated: no or bad token = 401); the caller owns `listen()` — never `app.start()`, which
 * swallows bind errors. A message or reaction naming another tenant is dropped before its handler:
 * the SDK's Entra branch validates a token against the tenant the token itself names. */
export function createTeamsApp(
  config: TeamsAppConfig, expressApp: Express, onMessage: (ctx: IActivityContext<IMessageActivity>) => Promise<void>,
  onReaction?: (ctx: IActivityContext<IMessageReactionActivity>) => Promise<void>,
): App {
  const app = new App({
    clientId: config.botAppId,
    clientSecret: config.botAppPassword,
    tenantId: config.tenantId,
    dangerouslyAllowUnauthenticatedRequests: false,
    httpServerAdapter: new ExpressAdapter(expressApp, { logger: sdkLogger }),
    logger: sdkLogger,
  });
  app.use(async (ctx) => {
    const tenant = activityTenant(ctx.activity);
    if (tenant && tenant !== config.tenantId) {
      console.error(`teams: dropped a ${ctx.activity.type} activity from another tenant (${tenant})`);
      return;
    }
    await ctx.next();
  });
  app.on("message", onMessage);
  if (onReaction) app.on("messageReaction", onReaction);
  return app;
}
