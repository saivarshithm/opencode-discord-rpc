"use strict";

// Builds the distributable plugin by injecting the project-owned Discord
// Application ID into the release artifact. The open-source source tree keeps
// only the placeholder, so no credential is embedded in public source.
//
// Usage:
//   OPENCORD_APP_ID=<application id> npm run build
//
// Never commit OPENCORD_APP_ID or the generated dist/ output.

const fs = require("fs");
const path = require("path");

const PLACEHOLDER = "__OPENCORD_BUILD_APP_ID__";
const root = path.join(__dirname, "..");
const sourcePath = path.join(root, "opencord.js");
const outDir = process.env.OPENCORD_BUILD_OUT
  ? path.resolve(process.env.OPENCORD_BUILD_OUT)
  : path.join(root, "dist");

const id = (process.env.OPENCORD_APP_ID || "").trim();
if (!/^\d{17,20}$/.test(id)) {
  console.error("OPENCORD_APP_ID must be a 17-20 digit Discord Application ID.");
  console.error("Provide it in the release environment (CI secret). Do not commit it.");
  process.exit(1);
}

const source = fs.readFileSync(sourcePath, "utf8");
const occurrences = source.split(PLACEHOLDER).length - 1;
if (occurrences !== 1) {
  console.error("Expected exactly one " + PLACEHOLDER + " marker in opencord.js, found " + occurrences + ".");
  process.exit(1);
}

const output = source.replace(PLACEHOLDER, id);
if (output.includes(PLACEHOLDER)) {
  console.error("Placeholder still present after injection.");
  process.exit(1);
}
if (!output.includes('var BUILD_CLIENT_ID = "' + id + '"')) {
  console.error("Injected identity not found in the output.");
  process.exit(1);
}

fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(path.join(outDir, "opencord.js"), output);
fs.copyFileSync(path.join(root, "VERSION"), path.join(outDir, "VERSION"));

console.log("Built " + path.join(outDir, "opencord.js") + " with the injected project identity.");
