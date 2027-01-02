// Run with node tests/test_sizes.js. Validate the supplied chart against the selling sizes.
const fs = require("node:fs");
const path = require("node:path");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const html = fs.readFileSync(path.join(__dirname, "..", "index.html"), "utf8");
const chart = html.match(/<dialog id="merch-size-modal"[\s\S]*?<\/dialog>/)?.[0];
assert(chart, "Missing Raglan guide");
const rows = Array.from(chart.matchAll(/<tr data-size="(\w+)">([\s\S]*?)<\/tr>/g), ([,size,row]) => {
  const values = Array.from(row.matchAll(/<td>(\d+)–(\d+) <small>(cm|kg)<\/small><\/td>/g));
  assert.deepEqual(values.map(m => m[3]), ["cm","kg"]);
  const label = values.map(m => m[1] + " đến " + m[2] + " " + m[3]).join(", ");
  assert(row.includes('data-pick-size aria-label="Chọn size ' + size + ', ' + label + '"'));
  return [size, ...values.map(m => m[1] + "-" + m[2])];
});
assert.deepEqual(rows, [
  ["S", "150-165", "40-55"], ["M", "165-175", "55-75"],
  ["L", "175-185", "75-90"], ["XL", "185-195", "90-110"]
]);
for (const id of ["btn-open-size-inline","btn-rec-size-guide","btn-pdp-size-guide","btn-fullset-size-guide"]) {
  assert.equal(html.split('id="' + id + '"').length, 2, id);
}
const products = vm.runInNewContext(html.slice(html.indexOf("const MERCH_PRODUCTS ="),html.indexOf("const POSTER_MAP")) + "\nMERCH_PRODUCTS");
assert.deepEqual(Array.from(products.filter(p => p.sizes.length), p => p.id), ["RS-01", "FULL-SET", "CB-01", "CB-02"]);
for (const p of products.filter(p => p.sizes.length)) {
  assert.deepEqual(Array.from(p.sizes), rows.map(([size]) => size));
}
console.log("OK: 4 exact size ranges, 4 launchers, 4 sized products, accessories excluded");
