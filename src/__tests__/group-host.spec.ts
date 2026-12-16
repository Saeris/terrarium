import { describe, expect, it } from "vite-plus/test";
import { wslLauncher } from "../engines/group-host";

// Before a host in WSL starts, Terrarium asks whether WSL reaches Windows, from where the host will run: a probe from another distribution, or as another user, could pass where the host's own requests are dropped, or fail where they'd get through.
describe("where a probe for a group host in WSL runs", () => {
  it("runs in the host's own distribution, as its own user", () => {
    expect(
      wslLauncher([
        "wsl",
        "-d",
        "Ubuntu",
        "-u",
        "me",
        "-e",
        "/home/me/group-host/target/release/terrarium-group-host"
      ])
    ).toEqual(["wsl", "-d", "Ubuntu", "-u", "me"]);
  });

  it("finds them however the command says what it runs", () => {
    expect(
      wslLauncher(["wsl.exe", "--distribution", "Debian", "--", "host"])
    ).toEqual(["wsl.exe", "--distribution", "Debian"]);
    expect(wslLauncher(["wsl", "-d", "Ubuntu", "/home/me/host"])).toEqual([
      "wsl",
      "-d",
      "Ubuntu"
    ]);
  });

  it("runs in the default distribution when the command names none", () => {
    expect(wslLauncher(["wsl", "-e", "host"])).toEqual(["wsl"]);
  });
});
