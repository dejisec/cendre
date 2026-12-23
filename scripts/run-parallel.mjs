// Run several npm scripts at once. Prints a script's output only if it fails.
import { spawn } from "node:child_process";

const results = await Promise.all(
  process.argv.slice(2).map(
    (name) =>
      new Promise((resolve) => {
        const started = Date.now();
        const child = spawn("npm", ["run", "--silent", name], { stdio: ["ignore", "pipe", "pipe"] });
        let output = "";
        child.stdout.on("data", (d) => (output += d));
        child.stderr.on("data", (d) => (output += d));
        child.on("close", (code) => {
          console.log(`${code === 0 ? "ok  " : "FAIL"} ${name} (${((Date.now() - started) / 1000).toFixed(1)}s)`);
          resolve({ name, code, output });
        });
      }),
  ),
);
const failed = results.filter((r) => r.code !== 0);
for (const { name, output } of failed) console.log(`\n===== ${name} =====\n${output}`);
process.exit(failed.length ? 1 : 0);
