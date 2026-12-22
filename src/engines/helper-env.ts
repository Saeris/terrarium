/**
 * What a program Terrarium starts beside the sandbox is handed of this process's environment: a group host, its console, the reference PDS. What any program needs to run where it is, and nothing else, since in CI the rest is where a job's secrets are, and the program may be someone else's, or the pull request's own. Anything more is given to it by name (`env` in `groupHost`).
 */

/** Uppercase, as Windows takes them in any case. None may hold a secret: a runner's are named one by one, since a self-hosted one's registration token is a `RUNNER_` variable too, and `NODE_OPTIONS` isn't here, since it's this process's own: only the reference PDS, which is Terrarium's own code in a process of its own, is given it. */
const PASSED: ReadonlySet<string> = new Set([
  // Finding programs, and the libraries they load.
  "PATH",
  "PATHEXT",
  "LD_LIBRARY_PATH",
  "DYLD_LIBRARY_PATH",
  "COMSPEC",
  "SHELL",
  // Windows', without which some programs don't start.
  "SYSTEMROOT",
  "SYSTEMDRIVE",
  "WINDIR",
  "PROGRAMDATA",
  "PROGRAMFILES",
  "PROGRAMFILES(X86)",
  "NUMBER_OF_PROCESSORS",
  "PROCESSOR_ARCHITECTURE",
  // Where the person's and the system's files are.
  "HOME",
  "USERPROFILE",
  "APPDATA",
  "LOCALAPPDATA",
  "TEMP",
  "TMP",
  "TMPDIR",
  // Who and where they are.
  "USER",
  "USERNAME",
  "LOGNAME",
  "LANG",
  "LANGUAGE",
  "TZ",
  // That it's in CI. GitHub's runner stops what a job leaves running by finding its tracking ID in a process's environment, so without it a host would run on after a job that's cancelled.
  "CI",
  "GITHUB_ACTIONS",
  "RUNNER_TRACKING_ID",
  "RUNNER_ARCH",
  "RUNNER_DEBUG",
  "RUNNER_ENVIRONMENT",
  "RUNNER_NAME",
  "RUNNER_OS",
  "RUNNER_TEMP",
  "RUNNER_TOOL_CACHE",
  // Terrarium's own, as the README has them.
  "TERRARIUM_GROUP_HOST_LOG",
  "TERRARIUM_REFERENCE_LOG",
  "TERRARIUM_UNOWNED",
  "TERRARIUM_URL"
]);

/** A variable's name as the system tells it from others. */
const named = (name: string): string =>
  process.platform === "win32" ? name.toUpperCase() : name;

/** The environment of a program Terrarium starts: what's passed on of this process's, and `own` over it. */
export const helperEnv = (
  own: Readonly<Record<string, string>> = {}
): Record<string, string | undefined> => {
  const given = new Set(Object.keys(own).map(named));

  return {
    ...Object.fromEntries(
      Object.entries(process.env).filter(([name]) => {
        const as = named(name);

        // Windows would take whichever of `Path` and `PATH` sorts first, not the one given.
        return (PASSED.has(as) || as.startsWith("LC_")) && !given.has(as);
      })
    ),
    ...own
  };
};
