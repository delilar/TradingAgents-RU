// SPDX-License-Identifier: Apache-2.0
import { runControlledSearchBenchmark } from "../dist/integrations/osengine/arc-controlled-search-benchmark.js";

if (process.argv.length !== 2) {
  throw Error("TEST_ONLY benchmark accepts no archive, market, transport or other arguments");
}
console.log(JSON.stringify(await runControlledSearchBenchmark(), null, 2));
