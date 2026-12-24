import { describe, expect, it } from "vite-plus/test";
import { isLoopback } from "../hosts";

/**
 * An interceptor told to refuse what the sandbox doesn't own lets a request through when `isLoopback` says its host is this machine, so a name wrongly taken for this machine is looked up in the real DNS, and a request goes wherever whoever owns the name points it. Asked through `new URL`, as every interceptor asks, since that's what turns an address's other spellings into one.
 */
describe("an address on this machine", () => {
  it.for([
    "localhost",
    "LOCALHOST",
    "alice.terrarium.test.localhost",
    "127.0.0.1",
    "127.0.0.1.",
    "127.255.255.254",
    "127.1",
    "0x7f.0.0.1",
    "0177.0.0.1",
    "2130706433",
    "[::1]",
    "[0:0:0:0:0:0:0:1]",
    "[::ffff:127.0.0.1]",
    "[::ffff:7fff:fffe]"
  ])("is %s, so the app under test there is still reached", (host) => {
    expect(isLoopback(new URL(`http://${host}:5173/`).hostname)).toBe(true);
  });

  it.for([
    "127.attacker.example",
    "127.0.0.1.example",
    "127.0.0.1.attacker.example",
    "localhost.example",
    "notlocalhost",
    "128.0.0.1",
    "1.127.0.0",
    "10.0.0.1",
    "0.0.0.0",
    "[::]",
    "[::2]",
    "[::ffff:128.0.0.1]",
    "[::ffff:10.0.0.1]",
    "[7f00::1]"
  ])("is not %s, which would leave it", (host) => {
    expect(isLoopback(new URL(`http://${host}:5173/`).hostname)).toBe(false);
  });
});
