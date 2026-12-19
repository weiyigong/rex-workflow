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
  r.ui = {
    pick = function(spec)
      fake.picks[#fake.picks + 1] = spec
      local a = table.remove(fake.pick_answers, 1)
      if a == nil then return nil, "cancelled" end
      return a
    end,
    input = function(spec)
      fake.inputs[#fake.inputs + 1] = spec
      local a = table.remove(fake.input_answers, 1)
      if a == nil then return nil, "cancelled" end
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
  for _, name in ipairs({ "workflow_canvas", "workflow_run", "workflow_gates", "workflow_focus_blocked" }) do
    check("setup registers " .. name, fake.actions[name] ~= nil)
    check(name .. " is a valid action name", name:match("^[a-z0-9_]+$") ~= nil)
  end
  check("palette-only by default", #fake.binds == 0, #fake.binds)
  check("category is Workflow", fake.actions.workflow_gates.category == "Workflow")
  check("workflow_gates takes no arguments (no decision arg)", fake.actions.workflow_gates.args == nil)
  check("workflow_focus_blocked takes no arguments", fake.actions.workflow_focus_blocked.args == nil)
end

do
  local fake = new_fake()
  load_module(fake).setup({ bin = BIN, keys = "leader" })
  local keys = {}
  for _, b in ipairs(fake.binds) do keys[b.action] = b.key end
  check("leader binds 4 keys", #fake.binds == 4, #fake.binds)
  check("leader canvas key", keys.workflow_canvas == "ctrl+alt+shift+w>c", keys.workflow_canvas)
  check("leader gates key", keys.workflow_gates == "ctrl+alt+shift+w>g", keys.workflow_gates)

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

if #failures > 0 then
  error("harness: " .. #failures .. " failed, " .. passed .. " passed:\n  " .. table.concat(failures, "\n  "), 0)
end
print("harness: all " .. passed .. " passed")
