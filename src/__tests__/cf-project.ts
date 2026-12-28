import { cp, symlink } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { temporaryDirectory } from "../temporary";

/** A copy of the `cf` app fixture that's one spec file's own, removed with its directory. `cf build` writes into the project, so two spec files, each in a process of its own, can't share one; and `cf` looks for its build tool in the project's own `node_modules`, which is this repository's here, linked. */
export const cfProject = async (): Promise<
  AsyncDisposable & { readonly path: string }
> => {
  const project = await temporaryDirectory();

  await cp(
    fileURLToPath(new URL("./fixtures/cf-app", import.meta.url)),
    project.path,
    { recursive: true }
  );
  await symlink(
    fileURLToPath(new URL("../../node_modules", import.meta.url)),
    join(project.path, "node_modules"),
    "junction"
  );

  return project;
};
