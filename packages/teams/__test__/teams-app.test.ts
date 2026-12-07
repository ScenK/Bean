import { Client } from "@microsoft/teams.api";
import express from "express";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, expect, test, vi } from "vitest";
import { activityTenant, createTeamsApp, sdkLogger } from "../src/teams-app.js";
import { sendTo, updateIn, type ActivitiesFor } from "../src/teams-transport.js";

const CONFIG = { botAppId: "00000000-0000-0000-0000-000000000001", botAppPassword: "secret", tenantId: "tenant-a" };
const servers: Server[] = [];
afterEach(() => { for (const s of servers.splice(0)) s.close(); vi.restoreAllMocks(); });

async function listen(server: Server): Promise<string> {
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

const activity = (tenantId?: string) => ({
  type: "message", id: "1", text: "hi", channelId: "msteams", serviceUrl: "https://smba.trafficmanager.net/amer/",
  from: { id: "29:u" }, recipient: { id: "28:bean" }, conversation: { id: "a:1", conversationType: "personal", ...(tenantId ? { tenantId } : {}) },
});

test("POST /api/messages without a valid JWT is 401 and never reaches the handler", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const ex = express();
  const onMessage = vi.fn(async () => {});
  await createTeamsApp(CONFIG, ex, onMessage).initialize();
  const base = await listen(createServer(ex));
  const post = (headers: Record<string, string>) => fetch(`${base}/api/messages`, {
    method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(activity(CONFIG.tenantId)),
  });
  expect((await post({})).status).toBe(401);
  expect((await post({ authorization: "Bearer not.a.jwt" })).status).toBe(401);
  expect(onMessage).not.toHaveBeenCalled();
});

test("an activity naming another tenant is dropped before the message handler", async () => {
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  const onMessage = vi.fn(async () => {});
  const app = createTeamsApp(CONFIG, express(), onMessage);
  await app.initialize();
  // The JWT check is behind us here (process() is what the HTTP route calls after it).
  const token = { appId: "", from: "azure" as const, fromId: "", serviceUrl: "https://smba.trafficmanager.net/amer/", isExpired: () => false };
  await app.process({ body: activity("tenant-b") as never, token });
  await app.process({ body: { ...activity(), channelData: { tenant: { id: "tenant-b" } } } as never, token });
  expect(onMessage).not.toHaveBeenCalled();
  expect(errors.mock.calls.flat().join(" ")).toContain("another tenant (tenant-b)");
  await app.process({ body: activity("tenant-a") as never, token });
  await app.process({ body: activity() as never, token }); // no tenant named: the JWT decides
  expect(onMessage).toHaveBeenCalledTimes(2);
});

test("messageReaction reaches its handler behind the same cross-tenant drop", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const onMessage = vi.fn(async () => {});
  const onReaction = vi.fn(async () => {});
  const app = createTeamsApp(CONFIG, express(), onMessage, onReaction);
  await app.initialize();
  const token = { appId: "", from: "azure" as const, fromId: "", serviceUrl: "https://smba.trafficmanager.net/amer/", isExpired: () => false };
  const reaction = (tenantId: string) => ({ ...activity(tenantId), type: "messageReaction", text: undefined, replyToId: "9", reactionsAdded: [{ type: "like" }] });
  await app.process({ body: reaction("tenant-b") as never, token });
  expect(onReaction).not.toHaveBeenCalled();
  await app.process({ body: reaction("tenant-a") as never, token });
  expect(onReaction).toHaveBeenCalledTimes(1);
  expect(onReaction.mock.calls[0]![0]).toMatchObject({ activity: { replyToId: "9", reactionsAdded: [{ type: "like" }] } });
  expect(onMessage).not.toHaveBeenCalled();
});

test("activityTenant reads the conversation's tenant, else channelData's", () => {
  expect(activityTenant({ conversation: { tenantId: "x" }, channelData: { tenant: { id: "y" } } })).toBe("x");
  expect(activityTenant({ channelData: { tenant: { id: "y" } } })).toBe("y");
  expect(activityTenant({})).toBeUndefined();
});

test("SDK warn/error logs reach stderr; info/debug stay quiet", () => {
  const err = vi.spyOn(console, "error").mockImplementation(() => {});
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  sdkLogger.warn("w");
  sdkLogger.error("e");
  sdkLogger.log("error", "via log");
  sdkLogger.child("x").warn("child");
  sdkLogger.info("i");
  sdkLogger.debug("d");
  expect(err.mock.calls.map((c) => c.at(-1))).toEqual(["w", "e", "via log", "child"]);
  expect(log).not.toHaveBeenCalled();
});

/** A fake regional Bot Framework endpoint recording each request's method + path. */
async function region(status = 200): Promise<{ url: string; hits: string[] }> {
  const hits: string[] = [];
  const url = await listen(createServer((req, res) => {
    hits.push(`${req.method} ${req.url}`);
    req.resume();
    res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify({ id: "act-1" }));
  }));
  return { url, hits };
}

test("the SDK client clone sends to each ref's own service URL, public endpoint, and rejects on HTTP failure", async () => {
  const amer = await region();
  const emea = await region();
  const down = await region(500);
  const api = new Client("https://smba.trafficmanager.net/teams/", { token: () => "tok" });
  // server.ts's production seam, verbatim.
  const activitiesFor: ActivitiesFor = (serviceUrl, conversationId) => api.clone({ serviceUrl }).conversations.activities(conversationId);
  const ref = (url: string, id: string) => ({ serviceUrl: url, bot: { id: "28:bean", isTargeted: true }, conversation: { id, conversationType: "personal" } });
  expect(await sendTo(ref(amer.url, "a:1"), activitiesFor, { type: "message", text: "hi" })).toBe("act-1");
  await updateIn(ref(emea.url, "a:2"), activitiesFor, "act-1", { type: "message", text: "edited" });
  expect(amer.hits).toEqual(["POST /v3/conversations/a:1/activities"]);
  expect(emea.hits).toEqual(["PUT /v3/conversations/a:2/activities/act-1"]);
  await expect(sendTo(ref(down.url, "a:3"), activitiesFor, { type: "message", text: "x" })).rejects.toThrow();
});
