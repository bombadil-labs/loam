import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { notebooks } from "./example.js";

test("the guide shows the results of the socket example", async () => {
  const html = readFileSync(new URL("./docs/index.html", import.meta.url), "utf8");
  const body = html.split("<tbody>")[1].split("</tbody>")[0];
  const rows = Array.from(body.matchAll(/<tr>(.*?)<\/tr>/gs), row =>
    Array.from(row[1].matchAll(/<t[hd][^>]*>([^<]+)<\/t[hd]>/g), cell => cell[1]));
  assert.deepEqual(await notebooks(), rows);
});
