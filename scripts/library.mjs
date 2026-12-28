#!/usr/bin/env node
import { addPackages, promote, readCatalog, rebase, rollback } from "../runtime/apps/library-store/src/store.mjs";
import { publishImage } from "../runtime/apps/library-store/src/publish.mjs";

const directory = process.env.CAC_LIBRARY_STATE;
const [command, ...args] = process.argv.slice(2);
if (!directory) throw new Error("Set CAC_LIBRARY_STATE to the operator-managed catalog directory");
// Ctrl-C stops the build (docker gets the signal too); staying alive lets the store release its lock.
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => {});
let result;
switch (command) {
  case "add":
    if (args.length < 2) throw new Error("Usage: node scripts/library.mjs add python pandas==3.0.0 [numpy==2.4.6 ...] | add npm lodash@4.17.21");
    result = await addPackages(directory, {
      ecosystem: args[0], specs: args.slice(1),
      // Needed for the first package only; afterwards the catalog remembers them.
      repository: process.env.CAC_LIBRARY_REPOSITORY,
      base: process.env.CAC_LIBRARY_BASE_IMAGE,
      platform: process.env.CAC_LIBRARY_PLATFORM,
    }, publishImage);
    break;
  case "rebase":
    if (args.length !== 1) throw new Error("Usage: node scripts/library.mjs rebase <sandbox-image@sha256:digest>");
    result = await rebase(directory, { base: args[0], platform: process.env.CAC_LIBRARY_PLATFORM }, publishImage);
    break;
  case "list":
    result = await readCatalog(directory);
    break;
  case "rollback":
    if (args.length !== 1) throw new Error("Usage: node scripts/library.mjs rollback <release-id>");
    result = await rollback(directory, args[0]);
    break;
  case "promote":
    if (args.length < 1 || args.length > 2) throw new Error("Usage: node scripts/library.mjs promote <test-catalog-directory> [release-id]");
    result = await promote(directory, args[0], args[1]);
    break;
  default:
    throw new Error("Usage: node scripts/library.mjs add | rebase | promote | list | rollback");
}
console.log(JSON.stringify(result, null, 2));
