// switchFrame end to end: steps in a sandboxed, cross-origin iframe of a
// headless browser, through this repository's JavaScript client (npm/mason),
// on a daemon of the script's own.
//
// The script stands alone, as the other scripts here do: Node strips its
// types (Node 22.18 or later runs a .ts file as is). Build the binaries and
// the client first:
//
//   make engine-build && (cd npm/mason && npm install && npm run build)
//   cd engine && MASON_CLI_BIN=$PWD/../dist/engine/bin/mason \
//     MASON_E2E_SCRATCH=<a scratch directory; frame-tapped.png is left there> \
//     [MASON_E2E_HTTP_PORT=<a free port, default 7523>] \
//     node e2e/switchFrame.e2e.ts [--only F1,F2,…]
//
// The page is served on 127.0.0.1 and the embedded documents on
// embed.localhost and deep.localhost at ports of their own, which Chromium
// resolves to this machine itself.
//
// F1 selects the embed by its URL and the frame nested in it by a pattern,
// evaluates scripts in both, and returns to the page.
// F2 selects by selector, from one frame to the one nested in it, tells two
// equal frames apart by index, waits for a frame the page adds later, and
// checks the refusals and that each leaves the selection as it was.
// F3 finds, waits for and copies text in the embed beside a decoy on the
// page, follows the embed to another document, reports it removed, and
// returns to the page with openLink and the tab steps.
// F4 taps the embed's button and reads its new state from a script, types,
// presses Enter, scrolls, drags and uploads in the embed, taps the page at a
// bare point meanwhile, and leaves a screenshot.
// F5 does F4's first steps through the CLI, REST and a flow file.
//
// Every action is printed as a `$ ` line followed by what it returned, so
// the output is the scenario's log; the addresses are printed as <page>,
// <embed> and <deep>. The script exits 1 at the end when any scenario failed.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

import "./cloneRoot.mjs";

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
);
const run = promisify(execFile);
const DAEMON = "switchFrame";
const device = "web-1";

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : undefined;
}
function env(name: string): string {
  const value = process.env[name] ?? "";
  if (value === "") throw new Error(`${name} is required`);
  return value;
}
const bin = env("MASON_CLI_BIN");
const scratch = env("MASON_E2E_SCRATCH");
const restAddress = `127.0.0.1:${process.env.MASON_E2E_HTTP_PORT ?? "7523"}`;
const only = arg("only")
  ?.split(",")
  .map((s) => s.trim());

const started = Date.now();
let token = "";
const sites = { page: "", embed: "", deep: "" };
function redact(line: string): string {
  let out = token === "" ? line : line.split(token).join("<token>");
  out = out.split(scratch).join("<scratch>");
  for (const [name, origin] of Object.entries(sites))
    if (origin !== "") out = out.split(origin).join(`<${name}>`);
  return out;
}
function say(line: string): void {
  const at = ((Date.now() - started) / 1000).toFixed(1).padStart(6);
  console.log(redact(`+${at}s ${line}`));
}
function show(cmd: string): void {
  console.log(redact(`$ ${cmd}`));
}
function print(value: unknown): void {
  console.log(redact(JSON.stringify(value, null, 2)));
}

// --- the client --------------------------------------------------------------

/* eslint-disable @typescript-eslint/no-explicit-any */
let mason: any;
let dev: any;
/* eslint-enable @typescript-eslint/no-explicit-any */
let isMasonError: (err: unknown, code?: string) => boolean;

/** Runs one command through the client, prints it and returns its data. */
async function step(name: string, params?: unknown): Promise<unknown> {
  show(`dev.${name}(${params === undefined ? "" : JSON.stringify(params)})`);
  const { data } = await dev[name](params);
  if (data !== undefined) print(data);
  return data;
}

/** Runs a command that must fail, prints and returns its message. */
async function stepFails(
  name: string,
  params: unknown,
  code?: string,
): Promise<string> {
  show(`dev.${name}(${JSON.stringify(params)})`);
  let message = "";
  await assert.rejects(
    async () => await dev[name](params),
    (err: unknown) => {
      const e = err as { code?: string; message?: string };
      message = e.message ?? "";
      console.log(redact(`  rejected ${e.code ?? "?"}: ${message}`));
      return code === undefined || isMasonError(err, code);
    },
    `${name} did not fail${code === undefined ? "" : ` with ${code}`}`,
  );
  return message;
}

/** Checks the title and origin a script reads: the selected document's. */
async function isIn(title: string, origin: string): Promise<void> {
  const script = "return document.title + ' at ' + location.origin";
  assert.equal(
    await step("evalBrowserScript", { script }),
    `${title} at ${origin}`,
  );
}

// --- the pages ---------------------------------------------------------------

const servers: Server[] = [];

const html = (title: string, body: string): string =>
  `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title>
<style>body { font: 18px/1.5 sans-serif; margin: 16px } iframe { border: 6px solid #6b7280; padding: 8px }</style></head>
<body>${body}</body></html>`;

/** Serves pages, by path, at host and returns the origin. */
async function serve(
  host: string,
  pages: Record<string, () => string>,
): Promise<string> {
  const server = createServer((req, res) => {
    const page = pages[(req.url ?? "/").split("?")[0] ?? "/"];
    res.writeHead(page === undefined ? 404 : 200, {
      "Content-Type": "text/html",
    });
    res.end(page?.());
  });
  servers.push(server);
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  const addr = server.address();
  return `http://${host}:${typeof addr === "object" && addr ? addr.port : 0}`;
}

async function servePages(): Promise<void> {
  sites.deep = await serve("deep.localhost", {
    "/nested": () => html("Nested", "<p>Nested text</p>"),
  });
  sites.embed = await serve("embed.localhost", {
    "/embed": () =>
      html(
        "Embed",
        `<h1>Embed</h1><p>Balance <b id="balance">42 in the embed</b></p><button id="press" onclick="this.textContent = 'Pressed'">Press me</button>
<p><iframe name="nested" width="320" height="90" src="${sites.deep}/nested?session=1"></iframe></p>
<form onsubmit="document.getElementById('sent').textContent = 'Sent ' + this.city.value; return false">
<input id="city"> <span id="sent"></span></form>
<div style="height: 500px"></div>
<button id="low" onclick="this.textContent = 'Low pressed'">Low</button>
<input id="file" type="file" style="display: none" onchange="this.nextElementSibling.textContent = this.files[0].name">
<button id="choose" onclick="document.getElementById('file').click()">Choose a file</button>
<div style="height: 60px"></div>
<div style="display: flex; gap: 120px; user-select: none">
<div id="card" onmousedown="window.dragged = true" style="width: 70px; height: 50px; background: #93c5fd">Card</div>
<div id="slot" onmouseup="if (window.dragged) this.textContent = 'Dropped'" style="width: 90px; height: 50px; background: #fcd34d">Slot</div></div>
<div style="height: 1500px"></div><p id="end">The end</p>`,
      ),
    "/second": () =>
      html(
        "Second",
        `<p>Second document</p><p id="soon"></p>
<script>setTimeout(() => { document.getElementById('soon').textContent = 'Ready now' }, 1500)</script>`,
      ),
    "/twin": () => html("Twin", "<p>Twin</p>"),
    "/late": () => html("Late", "<p>Late</p>"),
  });
  sites.page = await serve("127.0.0.1", {
    "/": () =>
      html(
        "Page",
        `<h1>Page</h1><button id="top" style="position: fixed; right: 16px; top: 16px" onclick="this.textContent = 'Page pressed'">Page button</button>
<p>Balance <b id="balance">7 on the page</b></p>
<iframe id="embed" title="Card form" sandbox="allow-scripts allow-same-origin allow-forms" width="520" height="320" src="${sites.embed}/embed"></iframe>
<iframe class="twin" width="200" height="80" src="${sites.embed}/twin"></iframe>
<iframe class="twin" width="200" height="80" src="${sites.embed}/twin"></iframe>
<script>
addEventListener('message', () => document.getElementById('embed').remove())
function addLater() {
  setTimeout(() => {
    const frame = document.createElement('iframe')
    frame.src = '${sites.embed}/late'
    document.body.append(frame)
  }, 1000)
}
</script>`,
      ),
  });
}

async function openPage(): Promise<void> {
  if (dev === undefined) {
    show(`mason.attach({ device: '${device}', platform: 'web' })`);
    dev = await mason.attach({ device, platform: "web" });
  }
  await step("openLink", `${sites.page}/`);
}

// --- the scenarios -----------------------------------------------------------

const scenarios: Record<string, () => Promise<void>> = {
  F1: async () => {
    await openPage();
    await isIn("Page", sites.page);
    await step("switchFrame", { url: `${sites.embed}/embed` });
    await isIn("Embed", sites.embed);
    await step("switchFrame", `${sites.deep}/nested?*`);
    await isIn("Nested", sites.deep);
    await step("switchFrame", { top: true });
    await isIn("Page", sites.page);
  },

  F2: async () => {
    await openPage();
    await step("switchFrame", { selector: { css: "#embed" } });
    await isIn("Embed", sites.embed);
    await step("switchFrame", { selector: { name: "nested" } });
    await isIn("Nested", sites.deep);
    await step("switchFrame", { top: true });
    await step("switchFrame", { selector: "card form" });
    await isIn("Embed", sites.embed);

    const twins = await stepFails("switchFrame", {
      url: `${sites.embed}/twin`,
    });
    assert.match(twins, /2 frames match/);
    for (const i of [0, 1])
      assert.ok(twins.includes(`\n  ${i}: ${sites.embed}/twin`), twins);
    await isIn("Embed", sites.embed);
    await step("switchFrame", { url: `${sites.embed}/twin`, index: 1 });
    await step("evalBrowserScript", {
      script: "document.title = 'Second twin'",
    });
    await step("switchFrame", { top: true });
    await step("switchFrame", { selector: { css: ".twin" }, index: 1 });
    await isIn("Second twin", sites.embed);

    const t0 = Date.now();
    const unknown = await stepFails("switchFrame", {
      url: `${sites.embed}/unknown?token=secret`,
      timeout: 1500,
    });
    const took = Date.now() - t0;
    assert.ok(took >= 1500 && took < 6000, `failed after ${took} ms`);
    assert.match(unknown, /the page's frames are:/);
    assert.ok(unknown.includes(`${sites.deep}/nested\n`), unknown);
    assert.doesNotMatch(unknown, /secret|session=/);

    await stepFails("switchFrame", {}, "USAGE");
    await stepFails("switchFrame", { url: "x", top: true }, "USAGE");
    await stepFails("switchFrame", { selector: { role: "button" } }, "USAGE");
    await isIn("Second twin", sites.embed);

    await step("switchFrame", { top: true });
    await step("evalBrowserScript", { script: "addLater()" });
    await step("switchFrame", { url: `${sites.embed}/late` });
    await isIn("Late", sites.embed);
  },

  F3: async () => {
    const embed = { url: `${sites.embed}/embed` };
    await openPage();
    await step("switchFrame", embed);
    await step("assertVisible", "42 in the embed");
    await step("assertNotVisible", "7 on the page");
    assert.equal(
      await step("copyTextFrom", { id: "balance" }),
      "42 in the embed",
    );
    await step("evalBrowserScript", { script: "location.href = '/second'" });
    await step("assertVisible", "Second document");
    await step("extendedWaitUntil", { visible: "Ready now", timeout: 10_000 });
    await step("extendedWaitUntil", { notVisible: "Press me", timeout: 5000 });

    await step("switchFrame", { top: true });
    await step("assertVisible", "7 on the page");
    await step("switchFrame", { selector: { id: "embed" } });
    // An embed may remove itself through its page; here the script does.
    await step("evalBrowserScript", {
      script: "parent.postMessage('remove me', '*')",
    });
    for (const [name, params] of [
      ["assertVisible", "Second document"],
      ["assertNotVisible", "Second document"],
      ["evalBrowserScript", { script: "return 1" }],
    ] as const)
      assert.match(
        await stepFails(name, params),
        /the selected frame \(.*\) is gone: the page removed it/,
      );
    await step("switchFrame", { top: true });
    await isIn("Page", sites.page);

    await openPage();
    await step("switchFrame", embed);
    await step("openLink", `${sites.page}/`);
    await isIn("Page", sites.page);
    await step("switchFrame", embed);
    await step("openTab", { url: `${sites.page}/`, tabLabel: "second" });
    await isIn("Page", sites.page);
    await step("switchFrame", embed);
    await step("closeTab");
    await isIn("Page", sites.page);
  },

  F4: async () => {
    const read = async (script: string): Promise<unknown> =>
      await step("evalBrowserScript", { script: `return ${script}` });
    const text = async (id: string): Promise<unknown> =>
      await read(`document.getElementById('${id}').textContent`);
    await openPage();
    const point = await read(
      `(() => { const r = document.getElementById('top').getBoundingClientRect(); return Math.round(r.x + r.width / 2) + ', ' + Math.round(r.y + r.height / 2) })()`,
    );

    await step("switchFrame", { url: `${sites.embed}/embed` });
    await step("assertVisible", "42 in the embed");
    await step("tapOn", "Press me");
    assert.equal(await text("press"), "Pressed");
    await step("tapOn", { point });
    show("dev.screenshot()");
    await writeFile(
      path.join(scratch, "frame-tapped.png"),
      await dev.screenshot(),
    );
    console.log("  frame-tapped.png");
    await step("switchFrame", { top: true });
    assert.equal(await text("top"), "Page pressed");

    await step("switchFrame", { url: `${sites.embed}/embed` });
    await step("inputText", { text: "Zürich", id: "city" });
    await step("pressKey", "Enter");
    assert.equal(await text("sent"), "Sent Zürich");
    await step("tapOn", { id: "low" });
    assert.equal(await text("low"), "Low pressed");
    const before = Number(await read("scrollY"));
    await step("scroll");
    // The wheel's scroll is under way when the step ends.
    const deadline = Date.now() + 5000;
    while (Number(await read("scrollY")) <= before)
      assert.ok(Date.now() < deadline, "the embed did not scroll");
    await step("dragAndDrop", {
      from: { id: "card" },
      to: { id: "slot" },
      holdDuration: 100,
    });
    assert.equal(await text("slot"), "Dropped");
    const file = path.join(scratch, "statement.txt");
    await writeFile(file, "statement");
    await step("uploadFile", { path: file, id: "choose" });
    assert.equal(await text("choose"), "statement.txt");
    await step("scrollUntilVisible", { element: "The end" });
    const below = await read(
      "document.getElementById('end').getBoundingClientRect().bottom - innerHeight",
    );
    assert.ok(Number(below) < 1, `The end is ${below} px below the embed`);
  },

  F5: async () => {
    const embed = `${sites.embed}/embed`;
    const script = "return document.getElementById('press').textContent";
    const got: Record<string, unknown> = {};

    const cli = async (...args: string[]): Promise<unknown> => {
      const argv = ["device", device, ...args, "-n", DAEMON, "--json"];
      show(
        `mason ${argv.map((a) => (/[ (]/.test(a) ? `"${a}"` : a)).join(" ")}`,
      );
      const { data } = JSON.parse((await run(bin, argv)).stdout);
      if (data !== undefined) print(data);
      return data;
    };
    await openPage();
    await cli("switchFrame", embed);
    await cli("assertVisible", "42 in the embed");
    await cli("tapOn", "Press me");
    got.cli = await cli("evalBrowserScript", "--script", script);
    await cli("switchFrame", "--top");

    const rest = async (name: string, body: unknown): Promise<unknown> => {
      const url = `http://${restAddress}/v1/devices/${device}/commands/${name}`;
      const json = JSON.stringify(body);
      show(
        `curl -X POST -H 'Authorization: Bearer <token>' ${url} -d '${json}'`,
      );
      const res = await fetch(url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: json,
      });
      const answer = (await res.json()) as { data?: unknown };
      console.log(`  HTTP ${res.status}`);
      assert.equal(res.status, 200, JSON.stringify(answer));
      if (answer.data !== undefined) print(answer.data);
      return answer.data;
    };
    await openPage();
    await rest("switchFrame", { url: embed });
    await rest("assertVisible", { text: "42 in the embed" });
    await rest("tapOn", { text: "Press me" });
    got.rest = await rest("evalBrowserScript", { script });
    await rest("switchFrame", { top: true });

    const flow = path.join(scratch, "frame.yaml");
    await writeFile(
      flow,
      `url: ${sites.page}/
env:
  EMBED: ${embed}
---
- openLink: ${sites.page}/
- switchFrame: \${EMBED}
- assertVisible: 42 in the embed
- tapOn: Press me
- evalBrowserScript:
    script: ${script}
    output: state
- assertTrue: \${state == 'Pressed'}
`,
    );
    const argv = ["device", device, "run", flow, "-n", DAEMON];
    show(`mason ${argv.join(" ")}`);
    console.log(redact((await run(bin, argv)).stdout.trim()));
    got.flow = await step("evalBrowserScript", { script });
    await step("switchFrame", { top: true });
    await isIn("Page", sites.page);

    assert.deepEqual(got, { cli: "Pressed", rest: "Pressed", flow: "Pressed" });
  },
};

// --- main --------------------------------------------------------------------

async function main(): Promise<void> {
  for (const id of only ?? [])
    if (scenarios[id] === undefined) throw new Error(`no scenario ${id}`);
  token = randomBytes(24).toString("hex");
  const client = await import(
    pathToFileURL(
      path.join(repoRoot, "npm", "mason", "dist", "esm", "index.js"),
    ).href
  );
  isMasonError = client.isMasonError;
  await mkdir(scratch, { recursive: true });
  await servePages();
  let failures = 0;
  try {
    show(`Mason.connect({ name: '${DAEMON}', http: '${restAddress}', token })`);
    mason = await client.Mason.connect({
      hub: false,
      name: DAEMON,
      http: restAddress,
      token,
    });
    if (!mason.started)
      throw new Error(`a daemon named ${DAEMON} is already running; stop it`);
    for (const [id, body] of Object.entries(scenarios)) {
      if (only !== undefined && !only.includes(id)) continue;
      console.log(`\n=== ${id}`);
      const t0 = Date.now();
      try {
        await body();
        say(`PASS ${id} (${Date.now() - t0} ms)`);
      } catch (error) {
        failures++;
        say(
          `FAIL ${id}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      await dev?.detach().catch(() => undefined);
      dev = undefined;
    }
  } catch (error) {
    failures++;
    say(
      `FAIL setup: ${error instanceof Error ? error.message : String(error)}`,
    );
  } finally {
    if (mason?.started === true) await mason.shutdown().catch(() => undefined);
    for (const server of servers) server.close();
  }
  say(
    failures === 0 ? "all scenarios passed" : `${failures} scenario(s) failed`,
  );
  process.exit(failures === 0 ? 0 : 1);
}

await main();
