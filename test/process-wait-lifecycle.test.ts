import { expect, test } from "bun:test";

for (const scenario of ["single", "parallel", "successive"] as const) {
  test(`native child waiter allows natural host exit after ${scenario} commands`, async () => {
    const module = new URL("../src/runtime/production-command.ts", import.meta.url).href;
    const source = `const {bunCommandRunner}=await import(${JSON.stringify(module)});
const run=()=>bunCommandRunner({command:"/usr/bin/true",args:[],env:{PATH:"/usr/bin:/bin"}});
const results=${scenario === "parallel" ? "await Promise.all([run(),run(),run()])" : scenario === "successive" ? "[await run(),await run(),await run()]" : "[await run()]"};
console.log(JSON.stringify(results.map(x=>x.exitCode)));`;
    const child = Bun.spawn([process.execPath, "--no-env-file", "-e", source], { stdout: "pipe", stderr: "pipe" });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const exit = await Promise.race([
        child.exited,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("Command completed but native waiter kept the host alive")), 5000);
        }),
      ]);
      expect(exit).toBe(0);
      expect(JSON.parse(await new Response(child.stdout).text())).toEqual(scenario === "single" ? [0] : [0, 0, 0]);
      expect(await new Response(child.stderr).text()).toBe("");
    } finally {
      clearTimeout(timer);
      if (child.exitCode === null) child.kill("SIGKILL");
      await child.exited;
    }
  });
}
