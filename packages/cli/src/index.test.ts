import { expect, it } from "vitest";

it("smoke: can import api-client", async () => {
  const mod = await import("./api-client.js");
  expect(mod.createApiClient).toBeDefined();
});

it("smoke: can import config module", async () => {
  const mod = await import("./config.js");
  expect(mod.loadConfig).toBeDefined();
  expect(mod.saveConfig).toBeDefined();
});
