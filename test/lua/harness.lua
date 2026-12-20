-- Offline test harness for rex/lua/rex_workflow/init.lua.
--
-- Run it as a Rex config file, which loads it with Rex's own Lua 5.1 and never contacts a server:
--   HARNESS_MODULE=<repo>/rex/lua/rex_workflow/init.lua HARNESS_DIR=<tmp dir> \
--     rex -S <tmp>/none.sock --autostart=false config check test/lua/harness.lua
-- The module is loaded with setfenv into an environment whose `rex` is a recording fake, so no
-- real Rex API call can happen. Prints "harness: all N passed", or raises an error listing failures.

local MODULE = assert(os.getenv("HARNESS_MODULE"), "HARNESS_MODULE is not set")
local DIR = assert(os.getenv("HARNESS_DIR"), "HARNESS_DIR is not set")
local BIN = "/opt/rex-wf/bin/rex-wf"
local real_json = rex.json

local passed, failures = 0, {}

local function check(name, cond, detail)
  if cond then
    passed = passed + 1
  else
    failures[#failures + 1] = name .. (detail and (": " .. tostring(detail)) or "")
  end
end

local function write_file(path, text)
  local f = assert(io.open(path, "w"))
  f:write(text)
  f:close()
end

-- A recording fake of the parts of `rex` the module uses.
local function new_fake()
  local fake = { calls = {}, actions = {}, binds = {}, picks = {}, inputs = {}, queued = {}, windows = {}, focused = {}, execs = {} }
  fake.pick_answers = {}
  fake.input_answers = {}
  -- Why a prompt returns nil once its answers run out: "cancelled", or e.g. "no_client" (no app).
  fake.pick_reason = "cancelled"
  fake.input_reason = "cancelled"
  fake.exec_handler = function() return { ok = true, code = 0, stdout = "", stderr = "" } end
  fake.sessions = {}          -- session_id -> list of blocks
  fake.pwd = nil

  local r = {}
  r.json = real_json
  r.action = function(spec) fake.actions[spec.name] = spec end
  r.bind = function(key, action) fake.binds[#fake.binds + 1] = { key = key, action = action } end
  r.exec = function(argv, opts)
    fake.execs[#fake.execs + 1] = { argv = argv, opts = opts }
    return fake.exec_handler(argv, opts)
  end
  r.layout = { block = function(spec) return { block = spec } end }
  -- Like Rex, a prompt called through pcall/xpcall asks no one and returns nil, "failed". Matched by
  -- function identity on the stack, not by name: a traceback names the call site's alias (`local pc = pcall`).
  local function under_pcall()
    local lvl = 2
    while true do
      local info = debug.getinfo(lvl, "f")
      if info == nil then return false end
      if info.func == pcall or info.func == xpcall then return true end
      lvl = lvl + 1
    end
  end
  r.ui = {
    pick = function(spec)
      fake.picks[#fake.picks + 1] = spec
      if under_pcall() then return nil, "failed" end
      local a = table.remove(fake.pick_answers, 1)
      if a == nil then return nil, fake.pick_reason end
      return a
    end,
    input = function(spec)
      fake.inputs[#fake.inputs + 1] = spec
      if under_pcall() then return nil, "failed" end
      local a = table.remove(fake.input_answers, 1)
      if a == nil then return nil, fake.input_reason end
      return a
    end,
  }
  r.client = {
    queue = function(name, args) fake.queued[#fake.queued + 1] = { name = name, args = args } end,
  }
  r.session = {
    list_blocks = function(args)
      local sid = args.session_id or fake.current_session
      local blocks = fake.sessions[sid]
      if blocks == nil then return nil, "session_not_found" end
      return { blocks = blocks }
    end,
    focus_block = function(args)
      fake.focused[#fake.focused + 1] = args
      return { revision = 1 }
    end,
    new_window = function(args)
      fake.windows[#fake.windows + 1] = args
      return { window_id = "window:new" .. #fake.windows, block_ids = { "block:new" .. #fake.windows } }
    end,
  }
  r.call = function(method, args)
    fake.calls[#fake.calls + 1] = { method = method, args = args }
    if method == "session.list" then
      local out = {}
      for sid in pairs(fake.sessions) do out[#out + 1] = { session_id = sid } end
      table.sort(out, function(a, b) return a.session_id < b.session_id end)
      return { sessions = out }
    end
    if method == "com.superlogical.terminal.pwd" then return { pwd = fake.pwd } end
    return nil, "not_found"
  end
  fake.rex = r
  return fake
end

-- Load a fresh copy of the module bound to `fake`.
local function load_module(fake)
  local chunk = assert(loadfile(MODULE))
  local env = setmetatable({ rex = fake.rex }, { __index = _G })
  setfenv(chunk, env)
  return chunk()
end

local function contains(list, value)
  for _, v in ipairs(list) do if v == value then return true end end
  return false
end

local function argv_str(argv)
  return table.concat(argv, " ")
end

local function status_json(runs)
  return real_json.encode(runs)
end

local function set_runs_index(state, runs)
  write_file(state .. "/runs.json", real_json.encode({ version = 1, runs = runs }))
end

-- Fixture: one run with a blocked agent (attached pane in another session), a quiet agent, and
-- two pending gates; plus a second run with nothing to do.
local function fixture_runs()
  return {
    {
      run_id = "r1", repo = "/repo", workflow = "team", rex_session = "session:run1", canvas_block = "block:canvas1",
      nodes = {
        { id = "plan_gate", type = "gate", status = "waiting on you", label = "Plan Gate", iter = 1 },
        { id = "coder", type = "agent", status = "needs you", label = "Coder", block_id = "block:attached", iter = 1 },
        { id = "reviewer", type = "agent", status = "quiet", label = "Reviewer", block_id = "block:rev", iter = 1 },
        { id = "test", type = "shell", status = "working", label = "Test", iter = 1 },
        { id = "land_gate", type = "gate", status = "waiting on you", label = "Land Gate", iter = 2 },
      },
    },
    { run_id = "r2", repo = "/repo", workflow = "solo", rex_session = "session:run2", canvas_block = "block:canvas2", nodes = {} },
  }
end

local function fixture_sessions(fake)
  fake.sessions["session:mine"] = { { block_id = "block:me", label = "zsh", placement = "placed", window_id = "window:m" } }
  fake.sessions["session:other"] = { { block_id = "block:attached", label = "claude", placement = "placed", window_id = "window:o" } }
  fake.sessions["session:run1"] = {
    { block_id = "block:canvas1", label = "rex-wf canvas", placement = "placed", window_id = "window:c1" },
    { block_id = "block:rev", label = "reviewer", placement = "placed", window_id = "window:r" },
  }
end

local CTX = { session_id = "session:mine", block_id = "block:me", client_id = "client:1", origin = "palette" }

---------------------------------------------------------------------------------------------------
-- setup and key modes

do
  local fake = new_fake()
  local m = load_module(fake)
  m.setup({ bin = BIN })
  check("version is 0.5.0", m.VERSION == "0.5.0", m.VERSION)
  local n = 0
  for _ in pairs(fake.actions) do n = n + 1 end
  check("setup registers 5 actions", n == 5, n)
  for _, name in ipairs({ "workflow_open", "workflow_canvas", "workflow_run", "workflow_gates", "workflow_focus_blocked" }) do
    check("setup registers " .. name, fake.actions[name] ~= nil)
    check(name .. " is a valid action name", name:match("^[a-z0-9_]+$") ~= nil)
  end
  check("palette-only by default", #fake.binds == 0, #fake.binds)
  check("category is Workflow", fake.actions.workflow_gates.category == "Workflow")
  check("workflow_gates takes no arguments (no decision arg)", fake.actions.workflow_gates.args == nil)
  check("workflow_focus_blocked takes no arguments", fake.actions.workflow_focus_blocked.args == nil)
  check("workflow_open title", fake.actions.workflow_open.title == "Workflow: Open", fake.actions.workflow_open.title)
  check("workflow_open category", fake.actions.workflow_open.category == "Workflow")
  check("workflow_open keywords mention home", fake.actions.workflow_open.keywords:find("home", 1, true) ~= nil)
end

do
  local fake = new_fake()
  load_module(fake).setup({ bin = BIN, keys = "leader" })
  local keys = {}
  for _, b in ipairs(fake.binds) do keys[b.action] = b.key end
  check("leader binds 5 keys", #fake.binds == 5, #fake.binds)
  check("leader open key", keys.workflow_open == "ctrl+alt+shift+w>o", keys.workflow_open)
  check("leader canvas key", keys.workflow_canvas == "ctrl+alt+shift+w>c", keys.workflow_canvas)
  check("leader gates key", keys.workflow_gates == "ctrl+alt+shift+w>g", keys.workflow_gates)

  fake = new_fake()
  load_module(fake).setup({ bin = BIN, keys = "direct" })
  keys = {}
  for _, b in ipairs(fake.binds) do keys[b.action] = b.key end
  check("direct binds 5 keys", #fake.binds == 5, #fake.binds)
  check("direct open key", keys.workflow_open == "ctrl+alt+shift+o", keys.workflow_open)
  check("direct canvas key", keys.workflow_canvas == "ctrl+alt+shift+w", keys.workflow_canvas)

  fake = new_fake()
  load_module(fake).setup({ bin = BIN, keys = "leader", leader = "ctrl+b" })
  keys = {}
  for _, b in ipairs(fake.binds) do keys[b.action] = b.key end
  check("custom leader", keys.workflow_run == "ctrl+b>r", keys.workflow_run)

  fake = new_fake()
  load_module(fake).setup({ bin = BIN, keys = { workflow_canvas = "ctrl+alt+shift+k" } })
  check("table keys", #fake.binds == 1 and fake.binds[1].key == "ctrl+alt+shift+k")

  fake = new_fake()
  local ok = pcall(function() load_module(fake).setup({ bin = BIN, keys = "bogus" }) end)
  check("unknown keys mode is an error", not ok)
end

do
  local fake = new_fake()
  local m = load_module(fake)
  m.setup({})
  local ok, err = pcall(fake.actions.workflow_gates.run, CTX, {})
  check("actions need bin", not ok and tostring(err):find("setup", 1, true) ~= nil, err)
end

---------------------------------------------------------------------------------------------------
-- workflow_gates

do -- no runs.json: nothing executed, the user is told
  local state = DIR .. "/state-empty"
  local fake = new_fake()
  load_module(fake).setup({ bin = BIN, state_dir = state })
  local res = fake.actions.workflow_gates.run(CTX, {})
  check("gates: no runs → no exec (no daemon start)", #fake.execs == 0, #fake.execs)
  check("gates: no runs → message", res.message ~= nil and res.message:find("no gate", 1, true) ~= nil, res.message)
  check("gates: message shown in palette", #fake.picks == 1)
  check("gates: dismissed message counts as shown", res.shown == true and res.reason == "cancelled", tostring(res.shown) .. " " .. tostring(res.reason))
end

do -- the fake models Rex: a prompt under pcall asks no one (so inform must call pick directly)
  local fake = new_fake()
  local ok, id, reason = pcall(fake.rex.ui.pick, { title = "x", items = { "ok" } })
  check("fake: pick under pcall → failed", ok and id == nil and reason == "failed", tostring(reason))
  local pc = pcall
  local ok3, id3, reason3 = pc(function() return fake.rex.ui.input({ title = "x" }) end)
  check("fake: aliased pcall is still pcall", ok3 and id3 == nil and reason3 == "failed", tostring(reason3))
  local ok4, id4, reason4 = xpcall(function() return fake.rex.ui.pick({ title = "x", items = { "ok" } }) end, debug.traceback)
  check("fake: pick under xpcall → failed", ok4 and id4 == nil and reason4 == "failed", tostring(reason4))
  local id2, reason2 = fake.rex.ui.pick({ title = "x", items = { "ok" } })
  check("fake: direct pick → cancelled", id2 == nil and reason2 == "cancelled", tostring(reason2))
end

do -- no app connected (e.g. `rex do workflow_gates`): the message and the reason come back
  local fake = new_fake()
  fake.pick_reason = "no_client"
  load_module(fake).setup({ bin = BIN, state_dir = DIR .. "/state-empty" })
  local res = fake.actions.workflow_gates.run(CTX, {})
  check("inform: pick called directly", #fake.picks == 1 and fake.picks[1].title == res.message)
  check("inform: no_client → reason surfaced", res.reason == "no_client", res.reason)
  check("inform: no_client → not shown", res.shown == false, tostring(res.shown))
  check("inform: no_client → message kept", res.message ~= nil and res.message:find("no gate", 1, true) ~= nil, res.message)

  fake = new_fake()
  fake.pick_reason = "no_client"
  load_module(fake).setup({ bin = BIN, state_dir = DIR .. "/state-empty" })
  res = fake.actions.workflow_focus_blocked.run(CTX, {})
  check("inform: focus no_client", res.reason == "no_client" and res.shown == false and res.message:find("nothing", 1, true) ~= nil, res.reason)

  fake = new_fake()
  fake.pick_answers = { "ok" }
  load_module(fake).setup({ bin = BIN, state_dir = DIR .. "/state-empty" })
  res = fake.actions.workflow_gates.run(CTX, {})
  check("inform: OK pressed → shown, no reason", res.shown == true and res.reason == nil, tostring(res.reason))

  fake = new_fake()
  fake.pick_reason = "timeout"
  load_module(fake).setup({ bin = BIN, state_dir = DIR .. "/state-empty" })
  res = fake.actions.workflow_gates.run(CTX, {})
  check("inform: timeout → shown", res.shown == true and res.reason == "timeout", tostring(res.reason))
end

do -- server option: rex-wf execs and panes talk to the configured Rex server
  local state = DIR .. "/state-gates"
  set_runs_index(state, { r1 = { run_id = "r1", status = "active" }, r2 = { run_id = "r2", status = "active" } })
  local fake = new_fake()
  fixture_sessions(fake)
  fake.exec_handler = function() return { ok = true, code = 0, stdout = status_json({}), stderr = "" } end
  load_module(fake).setup({ bin = BIN, state_dir = state, server = "unix:///tmp/iso/rex.sock" })
  fake.actions.workflow_gates.run(CTX, {})
  local env = fake.execs[1] and fake.execs[1].opts.env or {}
  check("server: exec REX_SERVER", env.REX_SERVER == "unix:///tmp/iso/rex.sock", env.REX_SERVER)
  check("server: exec REX_WF_REX_SERVER", env.REX_WF_REX_SERVER == "unix:///tmp/iso/rex.sock", env.REX_WF_REX_SERVER)
  check("server: exec still drops REX_WF_RUN", env.REX_WF_RUN == false)

  fake = new_fake()
  fake.current_session = "session:mine"
  fixture_sessions(fake)
  load_module(fake).setup({ bin = BIN, server = "unix:///tmp/iso/rex.sock" })
  fake.actions.workflow_open.run(CTX, { cwd = "/repo" })
  local penv = fake.windows[1] and fake.windows[1].layout.block.options.env or {}
  check("server: pane REX_SERVER", penv.REX_SERVER == "unix:///tmp/iso/rex.sock", penv.REX_SERVER)
  check("server: pane REX_WF_REX_SERVER", penv.REX_WF_REX_SERVER == "unix:///tmp/iso/rex.sock", penv.REX_WF_REX_SERVER)
  check("server: pane PATH untouched without node", penv.PATH == nil, penv.PATH)

  fake = new_fake()
  fake.current_session = "session:mine"
  fixture_sessions(fake)
  load_module(fake).setup({ bin = BIN })
  fake.actions.workflow_open.run(CTX, { cwd = "/repo" })
  check("server: unset → no pane env", fake.windows[1].layout.block.options.env == nil)
end

do -- two gates: pick, focus the run's canvas in its own session, switch app, decide nothing
  local state = DIR .. "/state-gates"
  set_runs_index(state, { r1 = { run_id = "r1", status = "active" }, r2 = { run_id = "r2", status = "active" } })
  local fake = new_fake()
  fixture_sessions(fake)
  fake.exec_handler = function(argv)
    return { ok = true, code = 0, stdout = status_json(fixture_runs()), stderr = "" }
  end
  fake.pick_answers = { "2" }
  load_module(fake).setup({ bin = BIN, state_dir = state, node = "/opt/node/bin/node" })
  local res = fake.actions.workflow_gates.run(CTX, {})
  check("gates: one status call", #fake.execs == 1, #fake.execs)
  check("gates: status argv", argv_str(fake.execs[1].argv) == BIN .. " status --all --json", argv_str(fake.execs[1].argv))
  local env = fake.execs[1].opts.env
  check("gates: node folder first on PATH", env.PATH:sub(1, #"/opt/node/bin:") == "/opt/node/bin:", env.PATH)
  check("gates: REX_WF_RUN removed", env.REX_WF_RUN == false and env.REX_WF_NODE == false)
  check("gates: picker lists both gates", #fake.picks == 1 and #fake.picks[1].items == 2)
  check("gates: picker item title", fake.picks[1].items[2].title == "Land Gate", fake.picks[1].items[2].title)
  check("gates: chose land_gate", res.gate == "land_gate", res.gate)
  check("gates: focused the run's canvas", #fake.focused == 1 and fake.focused[1].block_id == "block:canvas1" and fake.focused[1].session_id == "session:run1")
  check("gates: switched session", #fake.queued == 1 and fake.queued[1].name == "session.select" and fake.queued[1].args.session_id == "session:run1" and fake.queued[1].args.window_id == "window:c1")
  for _, e in ipairs(fake.execs) do
    local s = argv_str(e.argv)
    check("gates: never decides (" .. s .. ")", s:find("decide", 1, true) == nil and s:find("approve", 1, true) == nil)
  end
  check("gates: no new windows", #fake.windows == 0)
end

do -- cancelled pick does nothing
  local state = DIR .. "/state-gates"
  local fake = new_fake()
  fixture_sessions(fake)
  fake.exec_handler = function() return { ok = true, code = 0, stdout = status_json(fixture_runs()), stderr = "" } end
  load_module(fake).setup({ bin = BIN, state_dir = state })
  local res = fake.actions.workflow_gates.run(CTX, {})
  check("gates: cancel → cancelled", res.cancelled == true)
  check("gates: cancel → no focus", #fake.focused == 0 and #fake.queued == 0)
end

do -- a pick nobody could answer (no app connected) is a failure, never a user cancel
  local state = DIR .. "/state-gates"
  local fake = new_fake()
  fake.pick_reason = "no_client"
  fixture_sessions(fake)
  fake.exec_handler = function() return { ok = true, code = 0, stdout = status_json(fixture_runs()), stderr = "" } end
  load_module(fake).setup({ bin = BIN, state_dir = state })
  local res = fake.actions.workflow_gates.run(CTX, {})
  check("gates: no_client pick → failed, not cancelled", res.failed == true and res.cancelled == false and res.reason == "no_client", tostring(res.cancelled) .. " " .. tostring(res.reason))
  check("gates: no_client pick → no focus", #fake.focused == 0 and #fake.queued == 0)

  fake = new_fake()
  fake.pick_reason = "timeout"
  fixture_sessions(fake)
  fake.exec_handler = function() return { ok = true, code = 0, stdout = status_json(fixture_runs()), stderr = "" } end
  load_module(fake).setup({ bin = BIN, state_dir = state })
  res = fake.actions.workflow_gates.run(CTX, {})
  check("gates: timeout pick → cancelled", res.cancelled == true and res.failed == nil and res.reason == "timeout", tostring(res.reason))
end

do -- canvas pane gone: open a canvas for that run in this session
  local state = DIR .. "/state-gates"
  local runs = fixture_runs()
  runs[1].canvas_block = nil
  runs[1].nodes = { runs[1].nodes[1] }
  local fake = new_fake()
  fixture_sessions(fake)
  fake.exec_handler = function() return { ok = true, code = 0, stdout = status_json(runs), stderr = "" } end
  load_module(fake).setup({ bin = BIN, state_dir = state })
  local res = fake.actions.workflow_gates.run(CTX, {})
  check("gates: single gate skips the picker", #fake.picks == 0)
  check("gates: opens canvas window", #fake.windows == 1 and res.opened == true)
  local cmd = fake.windows[1].layout.block.options.command
  check("gates: canvas --run argv", argv_str(cmd) == BIN .. " canvas --run r1", argv_str(cmd))
end

do -- rex-wf status fails: the error is surfaced
  local state = DIR .. "/state-gates"
  local fake = new_fake()
  fake.exec_handler = function() return { ok = false, code = 1, stdout = "", stderr = "boom\n" } end
  load_module(fake).setup({ bin = BIN, state_dir = state })
  local ok, err = pcall(fake.actions.workflow_gates.run, CTX, {})
  check("gates: status failure raises", not ok and tostring(err):find("boom", 1, true) ~= nil, err)
end

---------------------------------------------------------------------------------------------------
-- workflow_focus_blocked

do
  local state = DIR .. "/state-gates"
  local fake = new_fake()
  fixture_sessions(fake)
  fake.exec_handler = function() return { ok = true, code = 0, stdout = status_json(fixture_runs()), stderr = "" } end
  local m = load_module(fake)
  m.setup({ bin = BIN, state_dir = state })
  local run = fake.actions.workflow_focus_blocked.run

  local r1 = run(CTX, {})
  check("focus: blocked agent first", r1.node == "coder" and r1.block_id == "block:attached", r1.node)
  local f1 = fake.focused[#fake.focused]
  check("focus: attached pane found in its own session", f1.session_id == "session:other" and f1.block_id == "block:attached")
  check("focus: switched to that session", fake.queued[#fake.queued].args.session_id == "session:other")

  local r2 = run(CTX, {})
  check("focus: then the quiet agent", r2.node == "reviewer", r2.node)
  local f2 = fake.focused[#fake.focused]
  check("focus: quiet pane in run session", f2.session_id == "session:run1" and f2.block_id == "block:rev")

  local r3 = run(CTX, {})
  check("focus: then a pending gate's canvas", r3.node == "plan_gate" and r3.block_id == "block:canvas1", r3.node)
  local r4 = run(CTX, {})
  check("focus: then the second gate", r4.node == "land_gate", r4.node)
  local r5 = run(CTX, {})
  check("focus: wraps around", r5.node == "coder", r5.node)

  for _, e in ipairs(fake.execs) do
    check("focus: only status is executed", argv_str(e.argv) == BIN .. " status --all --json", argv_str(e.argv))
  end
end

do -- a vanished pane is skipped
  local state = DIR .. "/state-gates"
  local runs = fixture_runs()
  runs[1].nodes[2].block_id = "block:gone"
  local fake = new_fake()
  fixture_sessions(fake)
  fake.exec_handler = function() return { ok = true, code = 0, stdout = status_json(runs), stderr = "" } end
  load_module(fake).setup({ bin = BIN, state_dir = state })
  local r = fake.actions.workflow_focus_blocked.run(CTX, {})
  check("focus: skips a pane that no longer exists", r.node == "reviewer", r.node)
end

do -- nothing to do
  local state = DIR .. "/state-idle"
  set_runs_index(state, { r9 = { run_id = "r9", status = "ended" } })
  local fake = new_fake()
  load_module(fake).setup({ bin = BIN, state_dir = state })
  local r = fake.actions.workflow_focus_blocked.run(CTX, {})
  check("focus: only ended runs → no exec", #fake.execs == 0)
  check("focus: nothing needs you", r.message ~= nil and r.message:find("nothing", 1, true) ~= nil, r.message)
end

---------------------------------------------------------------------------------------------------
-- workflow_run

do
  local state = DIR .. "/state-run"
  set_runs_index(state, {})
  local fake = new_fake()
  fixture_sessions(fake)
  fake.pwd = "file://myhost/Users/me/my%20repo/sub"
  fake.pick_answers = { "2" }
  fake.input_answers = { "fix the \"login\" bug; rm -rf $HOME" }
  local sleeps = 0
  fake.exec_handler = function(argv)
    if argv[1] == "git" then
      return { ok = true, code = 0, stdout = "/Users/me/my repo\n", stderr = "" }
    elseif argv[1] == "/bin/ls" then
      return { ok = true, code = 0, stdout = "pair.json\nsolo.json\nnotes.txt\n", stderr = "" }
    elseif argv[1] == "/bin/sleep" then
      sleeps = sleeps + 1
      if sleeps == 2 then
        local cmd = fake.windows[1].layout.block.options.command
        local id = cmd[6]
        set_runs_index(state, { [id] = { run_id = id, status = "active", rex_session = "session:new" } })
      end
      return { ok = true, code = 0, stdout = "", stderr = "" }
    end
    return { ok = false, code = 127, stdout = "", stderr = "unexpected " .. argv_str(argv) }
  end
  load_module(fake).setup({ bin = BIN, state_dir = state, node = "/opt/node/bin/node" })
  local res = fake.actions.workflow_run.run(CTX, {})
  check("run: pwd decoded and git root used", res.repo == "/Users/me/my repo", res.repo)
  check("run: git ran in the decoded pwd", fake.execs[1].argv[3] == "/Users/me/my repo/sub", fake.execs[1].argv[3])
  check("run: picker lists json files only", #fake.picks == 1 and #fake.picks[1].items == 2)
  check("run: chose solo", res.workflow == "solo", res.workflow)
  check("run: asked for the task", #fake.inputs == 1 and fake.inputs[1].title == "Task for solo")
  check("run: one pane opened", #fake.windows == 1)
  local opts = fake.windows[1].layout.block.options
  local cmd = opts.command
  check("run: via /bin/sh -c with positional args", cmd[1] == "/bin/sh" and cmd[2] == "-c" and cmd[4] == BIN)
  check("run: workflow file", cmd[5] == "/Users/me/my repo/.rex-wf/workflows/solo.json", cmd[5])
  check("run: task passed verbatim, never interpolated", cmd[7] == "fix the \"login\" bug; rm -rf $HOME" and cmd[3]:find("rm -rf", 1, true) == nil)
  check("run: run id shape", cmd[6] == res.run_id and res.run_id:match("^solo%-%d%d%d%d%-%d%d%d%d%-[a-z0-9][a-z0-9][a-z0-9][a-z0-9]$") ~= nil, res.run_id)
  check("run: pane cwd is the repo", opts.cwd == "/Users/me/my repo", opts.cwd)
  check("run: pane stays open", opts.exit ~= nil and opts.exit.on_completion == false)
  check("run: pane PATH has node", opts.env ~= nil and opts.env.PATH:find("/opt/node/bin:", 1, true) == 1)
  check("run: waited for the session", res.rex_session == "session:new", res.rex_session)
  check("run: switched to the run session", #fake.queued == 1 and fake.queued[1].name == "session.select" and fake.queued[1].args.session_id == "session:new")
  check("run: --run-id and --input each one argv entry", cmd[3]:find('--run-id="$2"', 1, true) ~= nil and cmd[3]:find('--input="$3"', 1, true) ~= nil, cmd[3])
  check("run: no detached option values", cmd[3]:find('--input "', 1, true) == nil and cmd[3]:find('--run-id "', 1, true) == nil, cmd[3])
end

do -- a task that starts with "-" (a markdown list) is passed verbatim as the --input= value
  local fake = new_fake()
  fake.input_answers = { "- fix the login bug\n- add tests" }
  fake.exec_handler = function(argv)
    if argv[1] == "/bin/ls" then return { ok = true, code = 0, stdout = "solo.json\n", stderr = "" } end
    if argv[1] == "/bin/sleep" then return { ok = true, code = 0, stdout = "", stderr = "" } end
    return { ok = true, code = 0, stdout = "/r\n", stderr = "" }
  end
  load_module(fake).setup({ bin = BIN, state_dir = DIR .. "/state-run", switch_wait = 0 })
  fake.actions.workflow_run.run(CTX, { cwd = "/r" })
  local cmd = #fake.windows == 1 and fake.windows[1].layout.block.options.command or {}
  check("run: dash task passed verbatim", cmd[7] == "- fix the login bug\n- add tests", cmd[7])
  check("run: dash task bound with --input=", type(cmd[3]) == "string" and cmd[3]:find('--input="$3"', 1, true) ~= nil, cmd[3])
end

do -- no workflows: tell the user how to make one; no pane
  local fake = new_fake()
  fake.exec_handler = function(argv)
    if argv[1] == "git" then return { ok = false, code = 128, stdout = "", stderr = "not a git repo" } end
    return { ok = false, code = 1, stdout = "", stderr = "No such file or directory" }
  end
  load_module(fake).setup({ bin = BIN, state_dir = DIR .. "/state-run" })
  local res = fake.actions.workflow_run.run(CTX, { cwd = "/tmp/x" })
  check("run: no workflows → hint", res.message ~= nil and res.message:find("rex-wf new solo", 1, true) ~= nil, res.message)
  check("run: no workflows → no pane", #fake.windows == 0)
end

do -- cancelling the task prompt starts nothing
  local fake = new_fake()
  fake.input_answers = {}
  fake.exec_handler = function(argv)
    if argv[1] == "/bin/ls" then return { ok = true, code = 0, stdout = "solo.json\n", stderr = "" } end
    return { ok = true, code = 0, stdout = "/r\n", stderr = "" }
  end
  load_module(fake).setup({ bin = BIN, state_dir = DIR .. "/state-run" })
  local res = fake.actions.workflow_run.run(CTX, { cwd = "/r" })
  check("run: one workflow skips the picker", #fake.picks == 0)
  check("run: cancel → cancelled", res.cancelled == true)
  check("run: cancel → no pane", #fake.windows == 0)
end

do -- task or workflow prompt with no app connected: failed (with the reason), nothing started
  local function attempt(files)
    local fake = new_fake()
    fake.pick_reason = "no_client"
    fake.input_reason = "no_client"
    fake.exec_handler = function(argv)
      if argv[1] == "/bin/ls" then return { ok = true, code = 0, stdout = files, stderr = "" } end
      return { ok = true, code = 0, stdout = "/r\n", stderr = "" }
    end
    load_module(fake).setup({ bin = BIN, state_dir = DIR .. "/state-run" })
    return fake.actions.workflow_run.run(CTX, { cwd = "/r" }), fake
  end
  local res, fake = attempt("solo.json\n")
  check("run: no_client task input → failed", res.failed == true and res.cancelled == false and res.reason == "no_client", tostring(res.reason))
  check("run: no_client task input → no pane", #fake.windows == 0)
  res, fake = attempt("pair.json\nsolo.json\n")
  check("run: no_client workflow pick → failed", res.failed == true and res.cancelled == false and res.reason == "no_client", tostring(res.reason))
  check("run: no_client workflow pick → no pane", #fake.windows == 0)
end

---------------------------------------------------------------------------------------------------
-- workflow_canvas (M1b behaviour kept)

do
  local fake = new_fake()
  fake.current_session = "session:run1"
  fixture_sessions(fake)
  load_module(fake).setup({ bin = BIN })
  local res = fake.actions.workflow_canvas.run(CTX, {})
  check("canvas: focuses the open canvas", res.opened == false and res.block_id == "block:canvas1")

  fake = new_fake()
  fake.current_session = "session:mine"
  fixture_sessions(fake)
  load_module(fake).setup({ bin = BIN })
  res = fake.actions.workflow_canvas.run(CTX, { cwd = "/repo" })
  check("canvas: opens a new canvas", res.opened == true and #fake.windows == 1)
  local o = fake.windows[1].layout.block.options
  check("canvas: argv and cwd", argv_str(o.command) == BIN .. " canvas" and o.cwd == "/repo")
  check("canvas: label", fake.windows[1].layout.block.label == "rex-wf canvas")
end

---------------------------------------------------------------------------------------------------
-- workflow_open (home screen)

do -- focus the home screen already placed in this session
  local fake = new_fake()
  fake.current_session = "session:mine"
  fixture_sessions(fake)
  table.insert(fake.sessions["session:mine"], { block_id = "block:home", label = "rex-wf home", placement = "placed", window_id = "window:h" })
  load_module(fake).setup({ bin = BIN })
  local res = fake.actions.workflow_open.run(CTX, {})
  check("open: focuses the open home", res.opened == false and res.block_id == "block:home", res.block_id)
  check("open: focus call", #fake.focused == 1 and fake.focused[1].block_id == "block:home")
  check("open: no new window", #fake.windows == 0)
  check("open: no exec (no daemon start)", #fake.execs == 0)
end

do -- an unplaced home block, or one in another session, does not count: open a new window
  local fake = new_fake()
  fake.current_session = "session:mine"
  fixture_sessions(fake)
  table.insert(fake.sessions["session:mine"], { block_id = "block:hidden", label = "rex-wf home", placement = "detached" })
  fake.sessions["session:other"][2] = { block_id = "block:home2", label = "rex-wf home", placement = "placed", window_id = "window:o" }
  fake.pwd = "file://myhost/Users/me/my%20repo"
  load_module(fake).setup({ bin = BIN, node = "/opt/node/bin/node" })
  local res = fake.actions.workflow_open.run(CTX, {})
  check("open: opens a new window", res.opened == true and #fake.windows == 1 and #fake.focused == 0)
  local w = fake.windows[1]
  local spec = w.layout.block
  check("open: window label", w.window_label == "workflow", w.window_label)
  check("open: block label", spec.label == "rex-wf home", spec.label)
  check("open: shell flavor", spec.flavor == "com.superlogical.terminal.shell", spec.flavor)
  check("open: argv is the bare binary", #spec.options.command == 1 and spec.options.command[1] == BIN, argv_str(spec.options.command))
  check("open: cwd from the invoking pane", spec.options.cwd == "/Users/me/my repo" and res.cwd == "/Users/me/my repo", spec.options.cwd)
  check("open: closes on exit (keep_open false)", spec.options.exit == nil)
  check("open: PATH has node", spec.options.env ~= nil and spec.options.env.PATH:find("/opt/node/bin:", 1, true) == 1)
  check("open: block id returned", res.block_id == "block:new1" and res.window_id == "window:new1")
  check("open: no exec", #fake.execs == 0)
end

do -- cwd arg wins; unknown folder → no cwd option
  local fake = new_fake()
  fake.current_session = "session:mine"
  fixture_sessions(fake)
  fake.pwd = "/elsewhere"
  load_module(fake).setup({ bin = BIN })
  fake.actions.workflow_open.run(CTX, { cwd = "/repo" })
  check("open: cwd arg", fake.windows[1].layout.block.options.cwd == "/repo", fake.windows[1].layout.block.options.cwd)

  fake = new_fake()
  fake.current_session = "session:mine"
  fixture_sessions(fake)
  load_module(fake).setup({ bin = BIN })
  local res = fake.actions.workflow_open.run(CTX, {})
  check("open: no known folder → no cwd", res.opened == true and fake.windows[1].layout.block.options.cwd == nil)
end

do -- the canvas label and the home label are distinct: canvas does not focus the home screen
  local fake = new_fake()
  fake.current_session = "session:mine"
  fixture_sessions(fake)
  table.insert(fake.sessions["session:mine"], { block_id = "block:home", label = "rex-wf home", placement = "placed", window_id = "window:h" })
  load_module(fake).setup({ bin = BIN })
  local res = fake.actions.workflow_canvas.run(CTX, {})
  check("canvas: home block is not the canvas", res.opened == true and argv_str(fake.windows[1].layout.block.options.command) == BIN .. " canvas")
end

---------------------------------------------------------------------------------------------------

if #failures > 0 then
  error("harness: " .. #failures .. " failed, " .. passed .. " passed:\n  " .. table.concat(failures, "\n  "), 0)
end
print("harness: all " .. passed .. " passed")
