import { expect, test } from "vitest";
import { accountRefreshMs } from "./refresh";

test("the pages that show the account refresh every 5 seconds", () => {
  expect(accountRefreshMs("/app")).toBe(5_000);
  expect(accountRefreshMs("/agent")).toBe(5_000);
});

test("every other page fetches once and stays quiet", () => {
  for (const path of ["/", "/proof", "/find", "/app/other", "/agentx", null]) {
    expect([path, accountRefreshMs(path)]).toEqual([path, 0]);
  }
});
