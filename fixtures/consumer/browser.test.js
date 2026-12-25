import { launchOptions } from "@saeris/terrarium/playwright";
import { chromium } from "playwright";
import { afterAll, beforeAll, expect, it } from "vitest";
import { signedIn, STARTING } from "./sandbox.js";

let bob;
let browser;

beforeAll(async () => {
  bob = await signedIn("bob", "cirrus");
  // The sandbox is in another process, so the browser reaches it through the sandbox's proxy.
  browser = await chromium.launch(
    await launchOptions(process.env.TERRARIUM_URL)
  );
}, STARTING);

afterAll(async () => {
  await browser?.close();
});

it("opens a page of the sandbox's, over HTTPS at its real name", async () => {
  const page = await browser.newPage();

  // The real directory has never heard of this DID, so only the sandbox can answer with the handle.
  await page.goto(`https://plc.directory/${bob.did}`);

  expect(await page.textContent("body")).toContain(`at://${bob.handle}`);
  expect(await page.evaluate(() => window.isSecureContext)).toBe(true);
});
