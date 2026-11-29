import assert from "node:assert/strict";
import { appendFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as wait } from "node:timers/promises";

import { matchesKey, stripTerminalSequences, type TuiMouseEvent, visibleWidth } from "@earendil-works/pi-tui";

import { createTaskPanel, type PanelTask, type PanelTheme } from "../src/task-panel.ts";

async function until(check: () => boolean) {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (check()) {
      return;
    }
    await wait(20);
  }
  assert.fail("Timed out waiting for the task panel to refresh");
}

const posix = { skip: process.platform === "win32", timeout: 10_000 };

async function checkClippingAndStop(t: TestContext) {
  const cwd = await mkdtemp(join(tmpdir(), "pi-bg-panel-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const running: PanelTask = {
    id: "run",
    name: "Live build",
    outputPath: join(cwd, "live.log"),
    status: "running",
    startedAt: new Date(Date.now() - 5000).toISOString(),
  };
  const finished: PanelTask = {
    id: "done",
    name: "Old test",
    outputPath: join(cwd, "old.log"),
    status: "completed",
    startedAt: "2026-01-01T00:00:00.000Z",
    finishedAt: "2026-01-01T00:01:05.000Z",
    exitCode: 0,
  };
  await writeFile(running.outputPath, "first line\n");
  await writeFile(finished.outputPath, "previous output\n");
  let jobs: PanelTask[] = [];
  let renders = 0;
  let closed = false;
  const terminal = { rows: 24 };
  const stopped: string[] = [];
  let finishStop: (() => void) | undefined;
  const keys = {
    matches(data: string, binding: string) {
      if (binding === "tui.select.up") {
        return matchesKey(data, "up");
      }
      if (binding === "tui.select.down") {
        return matchesKey(data, "down");
      }
      return false;
    },
  };
  const panel = createTaskPanel(
    {
      terminal: terminal as Parameters<typeof createTaskPanel>[0]["terminal"],
      requestRender: () => {
        renders++;
      },
    },
    keys,
    () => {
      closed = true;
      panel.dispose?.();
    },
    () => jobs,
    async (id) => {
      stopped.push(id);
      await new Promise<void>((resolve) => {
        finishStop = resolve;
      });
    },
  );
  t.after(() => panel.dispose?.());
  const display = () => panel.render(80).join("\n");
  assert.match(display(), /Background Tasks/);
  assert.match(display(), /No background tasks/);
  assert.match(display(), /Ask Pi to run your tests in the background/);
  jobs = [running, finished];
  await until(() => display().includes("first line"));
  assert.match(display(), /Background Tasks · 1 running/);
  assert.match(display(), /› [⠋⠙⠹⠸] Live build/);
  assert.match(display(), /✓ Old test.*1m 5s/);
  assert.ok(!display().includes("\x1b"));
  assert.doesNotMatch(display(), /live\.log/);
  const initialHeight = panel.render(80).length;

  await appendFile(running.outputPath, "\x1b[31mnew output\x1b[0m\n");
  await until(() => display().includes("new output"));
  assert.ok(
    !display()
      .split("\n")
      .find((line) => line.includes("new output"))!
      .includes("\x1b"),
  );
  assert.ok(panel.render(12).every((line) => visibleWidth(line) <= 12));

  assert.doesNotMatch(display(), /lines \d+–\d+ of/);
  terminal.rows = 4;
  assert.match(display(), /… new output/);
  assert.match(display(), /Esc close/);
  terminal.rows = 24;
  await appendFile(running.outputPath, `${"line\n".repeat(13)}last line\n`);
  await until(() => display().includes("last line"));
  assert.match(display(), /[⠋⠙⠹⠸] LIVE.*lines \d+–16 of 16/);
  assert.doesNotMatch(display(), /first line/);
  assert.equal(panel.render(80).length, initialHeight);

  assert.match(display(), /x stop/);
  panel.handleInput?.("x");
  assert.match(display(), /y stop/);
  panel.handleInput?.("\x1b[A"); // Confirmation keeps the same target.
  panel.handleInput?.("\x1b");
  assert.equal(closed, false);
  assert.deepEqual(stopped, []);
  panel.handleInput?.("x");
  panel.handleInput?.("y");
  assert.deepEqual(stopped, [running.id]);
  assert.match(display(), /› ◌ Live build.*stopping/);
  panel.handleInput?.("x");
  panel.handleInput?.("y");
  assert.deepEqual(stopped, [running.id]);

  jobs = [
    finished,
    {
      ...running,
      status: "killed",
      finishedAt: new Date().toISOString(),
      error: "Stopped from /bg-tasks",
    },
  ];
  assert.ok(finishStop);
  finishStop();
  await until(() => /› ■ Live build.*stopped/.test(display()));
  assert.doesNotMatch(display(), /Stopped from \/bg-tasks/);
  assert.match(display(), /last line/);

  panel.handleInput?.("\x1b[A");
  await until(() => display().includes("previous output"));
  assert.match(display(), /› ✓ Old test/);
  assert.equal(panel.render(80).length, initialHeight);
  panel.handleInput?.("x");
  panel.handleInput?.("y");
  assert.deepEqual(stopped, [running.id]);
  panel.handleInput?.("\x1b");
  assert.ok(closed);
  const rendersAtClose = renders;
  jobs = [];
  await wait(300);
  assert.equal(renders, rendersAtClose);
}

async function checkScrollbackAndDetails(t: TestContext) {
  const cwd = await mkdtemp(join(tmpdir(), "pi-bg-scroll-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const jobs: PanelTask[] = [
    {
      id: "other",
      name: "Other job",
      outputPath: join(cwd, "other.log"),
      status: "running",
    },
    {
      id: "chosen",
      name: "Chosen job",
      command: "npm test -- --watch",
      pid: 4242,
      cwd,
      outputPath: join(cwd, "chosen.log"),
      resultPath: join(cwd, "chosen.json"),
      status: "running",
      startedAt: new Date(Date.now() - 5000).toISOString(),
    },
  ];
  const path = jobs[1].outputPath;
  await writeFile(path, Array.from({ length: 36 }, (_, i) => `entry ${String(i + 1).padStart(2, "0")}\n`).join(""));
  const panel = createTaskPanel(
    {
      terminal: { rows: 24 } as Parameters<typeof createTaskPanel>[0]["terminal"],
      requestRender() {
        // This test renders explicitly when inspecting the panel.
      },
    },
    { matches: () => false },
    () => assert.fail("Panel closed"),
    () => jobs,
    () => Promise.reject(new Error("Unexpected stop")),
    "chosen",
  );
  t.after(() => panel.dispose());
  const display = (width = 80) => panel.render(width).join("\n");
  const press = (key: string) => panel.handleInput?.(key);
  await until(() => display().includes("entry 36"));
  assert.match(display(), /› [⠋⠙⠹⠸] Chosen job/);
  assert.match(display(), /LIVE/);
  assert.match(display(), /p details/);
  const baseHeight = panel.render(80).length;

  press("\x1b[5~"); // Page Up
  const earlier = display().match(/entry \d+/g);
  assert.ok(earlier?.length);
  assert.match(display(), /⏸ PAUSED/);
  assert.doesNotMatch(display(), /entry 36/);
  press("\x1b[6~"); // Page Down
  assert.match(display(), /entry 36/);
  press("\x1b[5~");
  await appendFile(path, "latest output\n");
  await wait(300);
  assert.deepEqual(display().match(/entry \d+/g), earlier);
  assert.doesNotMatch(display(), /latest output/);

  press("p");
  assert.equal(panel.render(80).length, baseHeight);
  const detailsWide = display(180);
  assert.match(detailsWide, /Task details · Chosen job/);
  assert.match(detailsWide, /Task ID:\s+chosen/);
  assert.match(detailsWide, /Status:\s+[⠋⠙⠹⠸] running/);
  assert.match(detailsWide, /Elapsed:\s+\d+s/);
  assert.match(detailsWide, /PID:\s+4242/);
  assert.ok(detailsWide.includes(path));
  assert.ok(detailsWide.includes(jobs[1].resultPath!));
  assert.match(detailsWide, /npm test -- --watch/);
  assert.ok(panel.render(20).every((line) => visibleWidth(line) <= 20));
  press("\x1b");
  assert.match(display(), /PAUSED/);
  press("\x1b[F"); // End
  await until(() => display().includes("latest output"));
  assert.match(display(), /LIVE/);
}

async function checkThemeTallPreviewAndOverflow(t: TestContext) {
  const cwd = await mkdtemp(join(tmpdir(), "pi-bg-theme-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const logPath = join(cwd, "tall.log");
  await writeFile(logPath, Array.from({ length: 30 }, (_, i) => `row ${String(i + 1).padStart(2, "0")}\n`).join(""));
  const jobs: PanelTask[] = Array.from({ length: 7 }, (_, i) => ({
    id: `job-${i + 1}`,
    name: `Task ${i + 1}`,
    outputPath: logPath,
    status: i === 0 ? "running" : "completed",
    startedAt: "2026-01-01T00:00:00.000Z",
    finishedAt: i === 0 ? undefined : "2026-01-01T00:00:12.000Z",
  }));
  const mockTheme: PanelTheme = {
    fg: (_color, text) => `\x1b[36m${text}\x1b[39m`,
    bg: (_color, text) => `\x1b[44m${text}\x1b[49m`,
    bold: (text) => `\x1b[1m${text}\x1b[22m`,
  };
  const panel = createTaskPanel(
    {
      terminal: { rows: 40 } as Parameters<typeof createTaskPanel>[0]["terminal"],
      requestRender() {
        // Explicit rendering below.
      },
    },
    { matches: () => false },
    () => assert.fail("Panel closed"),
    () => jobs,
    () => Promise.reject(new Error("Unexpected stop")),
    undefined,
    mockTheme,
  );
  t.after(() => panel.dispose());
  const render = (width = 90) => panel.render(width);
  await until(() => stripTerminalSequences(render().join("\n")).includes("row 30"));

  const lines = render(90);
  assert.ok(lines.every((line) => visibleWidth(line) === 90));
  assert.ok(lines.some((line) => line.includes("\x1b[44m")));
  const plain = stripTerminalSequences(lines.join("\n"));
  assert.match(plain, /Background Tasks · 1 running · 1\/7/);
  const visibleRows = plain.match(/row \d+/g) ?? [];
  assert.ok(visibleRows.length > 12, `Expected >12 preview rows on tall terminal, got ${visibleRows.length}`);
}

function mouseEvent(overrides: Partial<TuiMouseEvent> & Pick<TuiMouseEvent, "type">): TuiMouseEvent {
  return {
    button: "none",
    x: 4,
    y: 0,
    screenX: 4,
    screenY: 0,
    width: 80,
    height: 19,
    shift: false,
    alt: false,
    ctrl: false,
    ...overrides,
  };
}

async function checkMouseWheelAndClick(t: TestContext) {
  const cwd = await mkdtemp(join(tmpdir(), "pi-bg-mouse-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const firstLog = join(cwd, "first.log");
  const secondLog = join(cwd, "second.log");
  await writeFile(firstLog, Array.from({ length: 30 }, (_, i) => `first ${String(i + 1).padStart(2, "0")}\n`).join(""));
  await writeFile(secondLog, "second job output\n");
  const jobs: PanelTask[] = [
    { id: "first", name: "First job", outputPath: firstLog, status: "running" },
    { id: "second", name: "Second job", outputPath: secondLog, status: "completed", exitCode: 0 },
  ];
  const panel = createTaskPanel(
    {
      terminal: { rows: 24 } as Parameters<typeof createTaskPanel>[0]["terminal"],
      requestRender() {
        // Explicit rendering below.
      },
    },
    { matches: () => false },
    () => assert.fail("Panel closed"),
    () => jobs,
    () => Promise.reject(new Error("Unexpected stop")),
  );
  t.after(() => panel.dispose());
  const display = () => panel.render(80).join("\n");
  await until(() => display().includes("first 30"));
  assert.match(display(), /LIVE/);

  // Wheel up pauses LIVE and scrolls back.
  const upResult = panel.handleMouse?.(mouseEvent({ type: "wheel", wheelDelta: -6 }));
  assert.equal(upResult?.handled, true);
  assert.match(display(), /⏸ PAUSED/);
  assert.doesNotMatch(display(), /first 30/);

  // Wheel down past the bottom automatically resumes LIVE and loads new output.
  await appendFile(firstLog, "first 31\n");
  const downResult = panel.handleMouse?.(mouseEvent({ type: "wheel", wheelDelta: 10 }));
  assert.equal(downResult?.handled, true);
  await until(() => display().includes("first 31"));
  assert.match(display(), /LIVE/);

  // Pressing on the log output area returns undefined so Pi's text selection can drag-select logs.
  const outputPress = panel.handleMouse?.(mouseEvent({ type: "press", button: "left", y: 6 }));
  assert.equal(outputPress, undefined);

  // Left-clicking the second job row (y = 2: row 0 is top border, row 1 is first job, row 2 is second job).
  const clickResult = panel.handleMouse?.(mouseEvent({ type: "press", button: "left", y: 2 }));
  assert.equal(clickResult?.handled, true);
  await until(() => display().includes("second job output"));
  assert.match(display(), /› ✓ Second job/);
}

async function checkQueuedTaskDisplayAndStop(t: TestContext) {
  const cwd = await mkdtemp(join(tmpdir(), "pi-bg-queued-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const runningLog = join(cwd, "running.log");
  const queuedLog = join(cwd, "queued.log");
  await writeFile(runningLog, "upstream running\n");
  let jobs: PanelTask[] = [
    { id: "up01", name: "Upstream job", outputPath: runningLog, status: "running" },
    {
      id: "down02",
      name: "Downstream job",
      outputPath: queuedLog,
      status: "queued",
      queuedAt: "2026-01-01T00:00:00.000Z",
      after: ["up01"],
    },
  ];
  const stopped: string[] = [];
  const panel = createTaskPanel(
    {
      terminal: { rows: 24 } as Parameters<typeof createTaskPanel>[0]["terminal"],
      requestRender() {
        // Explicit rendering below.
      },
    },
    { matches: () => false },
    () => assert.fail("Panel closed"),
    () => jobs,
    async (id) => {
      stopped.push(id);
      await Promise.resolve();
    },
    "down02",
  );
  t.after(() => panel.dispose());
  const display = () => panel.render(80).join("\n");
  await until(() => display().includes("QUEUED"));
  assert.match(display(), /Background Tasks · 1 running, 1 queued/);
  assert.match(display(), /› ◷ Downstream job.*after Upstream job \(up01\)/);
  assert.match(display(), /◷ QUEUED/);
  assert.match(display(), /\(waiting for Upstream job \(up01\) to finish\)/);
  assert.match(display(), /x stop/);

  // Falls back to afterNames when an upstream task is not in the visible job list.
  jobs = [
    {
      ...jobs[1],
      after: ["up01", "old00"],
      afterNames: { up01: "Upstream job", old00: "Evicted job" },
    },
  ];
  await until(() => display().includes("Evicted job (old00)"));
  assert.match(display(), /› ◷ Downstream job.*after 2 tasks/);
  assert.match(display(), /\(waiting for Upstream job \(up01\), Evicted job \(old00\) to finish\)/);
  jobs = [
    { id: "up01", name: "Upstream job", outputPath: runningLog, status: "running" },
    {
      id: "down02",
      name: "Downstream job",
      outputPath: queuedLog,
      status: "queued",
      queuedAt: "2026-01-01T00:00:00.000Z",
      after: ["up01"],
    },
  ];
  await until(() => display().includes("1 running, 1 queued"));

  // Can stop a queued task.
  panel.handleInput?.("x");
  panel.handleInput?.("y");
  assert.deepEqual(stopped, ["down02"]);

  // Transitions cleanly to LIVE output once queued task starts running.
  await writeFile(queuedLog, "downstream started\n");
  jobs = [
    jobs[0],
    {
      ...jobs[1],
      status: "running",
      startedAt: new Date().toISOString(),
    },
  ];
  await until(() => display().includes("downstream started"));
  assert.match(display(), /LIVE/);
}

async function checkExpandCommand(t: TestContext) {
  const cwd = await mkdtemp(join(tmpdir(), "pi-bg-expand-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const firstLog = join(cwd, "first.log");
  const secondLog = join(cwd, "second.log");
  await writeFile(firstLog, "first output\n");
  await writeFile(secondLog, "second output\n");
  const longCommand = [
    "set -euo pipefail",
    "echo \x1b[32mstep 1\x1b[0m",
    "echo step 2",
    "echo step 3",
    "echo step 4",
    "echo step 5",
    "echo step 6",
    "echo step 7",
  ].join("\n");
  const jobs: PanelTask[] = [
    { id: "first", name: "Short cmd", command: "npm test -- --watch", outputPath: firstLog, status: "running" },
    { id: "second", name: "Long cmd", command: longCommand, outputPath: secondLog, status: "completed", exitCode: 0 },
  ];
  const terminal = { rows: 24 };
  const copied: string[] = [];
  const stopped: string[] = [];
  let copyFailure: Error | undefined;
  const keys = {
    matches(data: string, binding: string) {
      if (binding === "tui.select.up") {
        return matchesKey(data, "up");
      }
      if (binding === "tui.select.down") {
        return matchesKey(data, "down");
      }
      if (binding === "tui.select.confirm") {
        return matchesKey(data, "enter");
      }
      return false;
    },
  };
  const panel = createTaskPanel(
    {
      terminal: terminal as Parameters<typeof createTaskPanel>[0]["terminal"],
      requestRender() {
        // Explicit rendering below.
      },
    },
    keys,
    () => assert.fail("Panel closed"),
    () => jobs,
    async (id) => {
      stopped.push(id);
      await Promise.resolve();
    },
    undefined,
    undefined,
    async (text) => {
      if (copyFailure) {
        throw copyFailure;
      }
      copied.push(text);
      await Promise.resolve();
    },
  );
  t.after(() => panel.dispose());
  const display = (width = 80) => panel.render(width).join("\n");
  await until(() => display().includes("first output"));

  const baseHeight = panel.render(80).length;
  assert.match(display(), /› [⠋⠙⠹⠸] Short cmd/);
  assert.doesNotMatch(display(), /npm test -- --watch/);
  assert.match(display(), /Enter command/);
  assert.match(display(), /y copy/);

  // Enter expands the selected task inline (4-space indent, no $ prefix) and keeps height and live preview intact.
  panel.handleInput?.("\r");
  const expanded = display();
  assert.equal(panel.render(80).length, baseHeight);
  assert.match(expanded, /▾ [⠋⠙⠹⠸] Short cmd/);
  assert.match(expanded, / {4}npm test -- --watch/);
  assert.doesNotMatch(expanded, /\$ npm test/);
  assert.match(expanded, /first output/);
  assert.match(expanded, /Enter hide/);

  // y copies the selected command and shows transient feedback.
  panel.handleInput?.("y");
  await until(() => display().includes("Copied command"));
  assert.deepEqual(copied, ["npm test -- --watch"]);
  assert.match(display(), /✓ Copied command/);

  // Clicking on the expanded command row (y = 2) returns undefined for drag-selection,
  // while clicking the shifted second job row (y = 3) selects it, collapses the first, and clears the notice.
  assert.equal(panel.handleMouse?.(mouseEvent({ type: "press", button: "left", y: 2 })), undefined);
  const clickSecond = panel.handleMouse?.(mouseEvent({ type: "press", button: "left", y: 3 }));
  assert.equal(clickSecond?.handled, true);
  await until(() => display().includes("second output"));
  assert.match(display(), /› ✓ Long cmd/);
  assert.doesNotMatch(display(), /npm test -- --watch/);
  assert.doesNotMatch(display(), /Copied command/);
  assert.match(display(), /Enter command/);

  // Expanding a long multi-line command strips ANSI, caps rows with overflow note, and preserves height.
  panel.handleInput?.("\r");
  const longDisplay = display();
  assert.equal(panel.render(80).length, baseHeight);
  assert.match(longDisplay, /▾ ✓ Long cmd/);
  assert.match(longDisplay, / {4}set -euo pipefail/);
  assert.match(longDisplay, / {4}echo step 1/);
  assert.ok(!longDisplay.includes("\x1b"));
  assert.match(longDisplay, /… \(3 more lines\)/);
  assert.match(longDisplay, /second output/);
  assert.ok(panel.render(12).every((line) => visibleWidth(line) <= 12));

  // y copies the full untruncated command even when inline display is clipped.
  panel.handleInput?.("y");
  await until(() => display().includes("Copied command"));
  assert.deepEqual(copied, ["npm test -- --watch", longCommand]);

  // Clipboard failures surface cleanly in the footer.
  copyFailure = new Error("Clipboard unavailable");
  panel.handleInput?.("y");
  await until(() => display().includes("Copy failed: Clipboard unavailable"));
  copyFailure = undefined;

  // Tiny terminal omits command rows cleanly without overflowing.
  terminal.rows = 4;
  assert.ok(panel.render(80).every((line) => visibleWidth(line) <= 80));
  assert.match(display(), /second output/);
  terminal.rows = 24;

  // Pressing Enter again collapses the command and clears the notice.
  panel.handleInput?.("\r");
  assert.match(display(), /› ✓ Long cmd/);
  assert.doesNotMatch(display(), /set -euo pipefail/);
  assert.match(display(), /Enter command/);

  // j and k move between jobs (with wrap-around) and collapse any expanded command.
  panel.handleInput?.("\r");
  assert.match(display(), /▾ ✓ Long cmd/);
  panel.handleInput?.("k");
  await until(() => display().includes("first output"));
  assert.match(display(), /› [⠋⠙⠹⠸] Short cmd/);
  assert.doesNotMatch(display(), /set -euo pipefail/);

  // x followed by y still confirms stopping instead of copying.
  panel.handleInput?.("x");
  panel.handleInput?.("y");
  assert.deepEqual(stopped, ["first"]);
  assert.equal(copied.length, 2);

  panel.handleInput?.("j");
  await until(() => display().includes("second output"));
  assert.match(display(), /› ✓ Long cmd/);
}

async function checkFullTaskDetailsView(t: TestContext) {
  const cwd = await mkdtemp(join(tmpdir(), "pi-bg-details-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const outputPath = join(cwd, "task.log");
  const resultPath = join(cwd, "result.json");
  await writeFile(outputPath, "build output\n");
  const longCommand = Array.from({ length: 12 }, (_, i) => `echo \x1b[32mstep ${i + 1}\x1b[0m`).join("\n");
  let jobs: PanelTask[] = [
    {
      id: "ab12cd34",
      name: "Release build",
      command: longCommand,
      description: "Build and verify release artifacts",
      pid: 9876,
      cwd,
      outputPath,
      resultPath,
      status: "running",
      queuedAt: "2026-01-01T00:00:00.000Z",
      startedAt: "2026-01-01T00:00:10.000Z",
      after: ["dep00001"],
      afterNames: { dep00001: "Lint" },
      notifyOnCompletion: true,
      triggerOnCompletion: false,
    },
  ];
  const terminal = { rows: 20 };
  const copied: string[] = [];
  const panel = createTaskPanel(
    {
      terminal: terminal as Parameters<typeof createTaskPanel>[0]["terminal"],
      requestRender() {
        // Explicit rendering below.
      },
    },
    { matches: () => false },
    () => assert.fail("Panel closed"),
    () => jobs,
    () => Promise.reject(new Error("Unexpected stop")),
    undefined,
    undefined,
    async (text) => {
      copied.push(text);
      await Promise.resolve();
    },
  );
  t.after(() => panel.dispose());
  const display = (width = 120) => panel.render(width).join("\n");
  await until(() => display().includes("build output"));

  panel.handleInput?.("p");
  const topView = display();
  assert.match(topView, /Task details · Release build/);
  assert.match(topView, /Name:\s+Release build/);
  assert.match(topView, /Task ID:\s+ab12cd34/);
  assert.match(topView, /Status:\s+[⠋⠙⠹⠸] running/);
  assert.match(topView, /Elapsed:\s+\d+/);
  assert.match(topView, /PID:\s+9876/);
  assert.match(topView, /Queued:\s+2026-01-01T00:00:00\.000Z/);
  assert.match(topView, /Started:\s+2026-01-01T00:00:10\.000Z/);
  assert.match(topView, /After:\s+Lint \(dep00001\)/);
  assert.match(topView, new RegExp(`Cwd:\\s+${cwd.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
  assert.match(topView, new RegExp(`Output:\\s+${outputPath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
  assert.match(topView, new RegExp(`Result:\\s+${resultPath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
  assert.match(topView, /Notify:\s+notify only \(no follow-up\)/);
  assert.match(topView, /Esc\/p back/);
  assert.match(topView, /y copy/);
  assert.match(topView, /lines 1–\d+ of \d+/);

  // Scroll down with j, PageDown, and End to inspect description and full untruncated command without ANSI escapes.
  panel.handleInput?.("j");
  assert.match(display(), /lines 2–\d+ of \d+/);
  panel.handleInput?.("\x1b[6~"); // Page Down
  const midView = display();
  assert.match(midView, /Description:/);
  assert.match(midView, /Build and verify release artifacts/);
  assert.match(midView, /Command:/);
  panel.handleInput?.("\x1b[F"); // End
  const bottomView = display();
  assert.match(bottomView, /echo step 12/);
  assert.ok(!bottomView.includes("\x1b"));

  // Mouse wheel and Home scroll back to the top.
  const wheelUp = panel.handleMouse?.(mouseEvent({ type: "wheel", wheelDelta: -3 }));
  assert.equal(wheelUp?.handled, true);
  panel.handleInput?.("\x1b[H"); // Home
  assert.match(display(), /Name:\s+Release build/);

  // y copies the full command directly from details view, and another key clears the notice.
  panel.handleInput?.("y");
  await until(() => display().includes("Copied command"));
  assert.deepEqual(copied, [longCommand]);
  panel.handleInput?.("k");
  assert.doesNotMatch(display(), /Copied command/);

  // Task completion updates status, elapsed duration, finished timestamp, and error live while open.
  jobs = [
    {
      ...jobs[0],
      status: "failed",
      finishedAt: "2026-01-01T00:02:25.000Z",
      exitCode: 2,
      error: "Timed out after 135s",
      metadataError: "Disk full",
    },
  ];
  await until(() => display().includes("✗ failed (exit 2)"));
  const failedView = display();
  assert.match(failedView, /Elapsed:\s+2m 15s/);
  assert.match(failedView, /Finished:\s+2026-01-01T00:02:25\.000Z/);
  assert.match(failedView, /Error:\s+Timed out after 135s/);
  assert.match(failedView, /Metadata:\s+Disk full/);

  // Tiny widths and heights stay within bounds cleanly.
  assert.ok(panel.render(12).every((line) => visibleWidth(line) <= 12));
  terminal.rows = 4;
  assert.ok(panel.render(80).every((line) => visibleWidth(line) <= 80));
  assert.match(display(80), /Esc\/p back/);
  terminal.rows = 20;

  // Pressing p again closes details view back to the log inspector.
  panel.handleInput?.("p");
  assert.match(display(), /Background Tasks/);
  assert.match(display(), /build output/);
}

test("task panel marks clipped output and confirms stopping only the selected live job", posix, checkClippingAndStop);
test("opens a job by ID, freezes scrollback, and shows its task details", posix, checkScrollbackAndDetails);
test(
  "applies theme styling, fills tall preview height, and shows job overflow count",
  posix,
  checkThemeTallPreviewAndOverflow,
);
test("supports mouse wheel scrolling and clicking to select jobs", posix, checkMouseWheelAndClick);
test(
  "shows queued DAG tasks, allows stopping them, and switches to LIVE when started",
  posix,
  checkQueuedTaskDisplayAndStop,
);
test("expands and collapses the selected task command inline with Enter", posix, checkExpandCommand);
test("shows full scrollable task details with p, supports copying, and updates live", posix, checkFullTaskDetailsView);
