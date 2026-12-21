#!/usr/bin/env node
import { addPackage, readCatalog, rollback } from "../runtime/apps/library-store/src/store.mjs";
import { publishImage } from "../runtime/apps/library-store/src/publish.mjs";

const directory = process.env.CAC_LIBRARY_STATE;
const [command, ...args] = process.argv.slice(2);
if (!directory) throw new Error("Set CAC_LIBRARY_STATE to the operator-managed catalog directory");
let result;
switch (command) {
  case "add":
    if (args.length !== 2) throw new Error("Usage: node scripts/library.mjs add python pandas==3.0.0 | add npm lodash@4.17.21");
    result = await addPackage(directory, {
      ecosystem: args[0], spec: args[1],
      repository: process.env.CAC_LIBRARY_REPOSITORY || "",
      base: process.env.CAC_LIBRARY_BASE_IMAGE || "",
      platform: process.env.CAC_LIBRARY_PLATFORM || "linux/amd64",
    }, publishImage);
    break;
  case "list":
    result = await readCatalog(directory);
    break;
  case "rollback":
    if (args.length !== 1) throw new Error("Usage: node scripts/library.mjs rollback <release-id>");
    result = await rollback(directory, args[0]);
    break;
  default:
    throw new Error("Usage: node scripts/library.mjs add | list | rollback");
}
console.log(JSON.stringify(result, null, 2));
