import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { convergenceFixture } from "./horizon-convergence-fixture.js";

test("pre-Work source and packet hashing use private exact files and bounded Git before any provider", async () => {
  for (const stage of ["source", "packet"]) {
    const f = await convergenceFixture();
    try {
      const shim = join(f.root, "bin", "git");
      const injection = `const fs=require('node:fs');
if(process.env.CONVERGENCE_MODE==='input-timeout-${stage}'&&args.includes('hash-object')&&args.at(-1).endsWith('/${stage === "packet" ? "packet.json" : "source.txt"}')){
const file=args.at(-1),stat=fs.lstatSync(file);
fs.writeFileSync(process.env.CONVERGENCE_CALLS+'.input-bound',JSON.stringify({file,regular:stat.isFile(),mode:stat.mode&511,bytes:stat.size,started:Date.now()}));
setTimeout(()=>process.exit(8),40000);return;
}`;
      const original = await readFile(shim, "utf8");
      assert.equal(original.split("const fs=require('node:fs');").length, 2);
      await writeFile(shim, original.replace("const fs=require('node:fs');", injection));
      const result = f.run(`input-timeout-${stage}`);
      const record = JSON.parse(await readFile(f.calls + ".input-bound", "utf8"));
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /ETIMEDOUT/);
      assert.ok(Date.now() - record.started < 39_000, "the finite 40s shim is not the production timeout");
      assert.equal(record.regular, true);
      assert.ok(record.bytes > 0);
      if (stage === "packet") assert.equal(record.mode, 0o600);
      assert.equal(existsSync(record.file), false, "temporary source or packet custody is cleaned on refusal");
      assert.equal(await readFile(f.calls, "utf8"), "", "no worker or reviewer was invoked");
      assert.equal(await readFile(join(f.repo, "source.txt"), "utf8"), f.original);
    } finally {
      await rm(f.root, { recursive: true, force: true });
    }
  }
});
