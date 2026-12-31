-- Offline test harness for rex/lua/rex_workflow/init.lua.
--
-- Run it as a Rex config file, which loads it with Rex's own Lua 5.1 and never contacts a server
-- (Rex's Lua cannot make folders: the tmp dir needs state-gates, state-run, state-idle, state-last,
-- state-node, state-return, node-ck/bin and node-ck/src/cli first, as test/unit/luaPlugin.test.ts makes them):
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
  -- Like Rex, session.* fails for a session this connection is not attached to.
  fake.attached = { ["session:mine"] = true }
  local function refused(sid)
    if sid ~= nil and not fake.attached[sid] then return "stream is not attached to session " .. sid end
  end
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
      if refused(args.session_id) then return nil, refused(args.session_id) end
      local blocks = fake.sessions[sid]
      if blocks == nil then return nil, "session_not_found" end
      return { blocks = blocks }
    end,
    focus_block = function(args)
      if refused(args.session_id) then return nil, refused(args.session_id) end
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
    if method == "target.resolve" then
      for sid, blocks in pairs(fake.sessions) do
        for _, b in ipairs(blocks) do
          if b.block_id == args.queries[1] then
            local window = b.placement ~= "detached" and b.window_id or nil
            return { results = { { status = "resolved", target = { block_id = b.block_id, session_id = sid, window_id = window } } } }
          end
        end
      end
      return { results = { { status = "not_found" } } }
    end
    if method == "session.attach" or method == "session.detach" then
      fake.attached[args.session_id] = method == "session.attach" or nil
      return {}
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

local function fixture_focus(handled, status)
  return { ok = true, code = 0, stdout = real_json.encode({
    status = status or "current", handled = handled or {},
  }), stderr = "" }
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
  check("version is 0.6.0", m.VERSION == "0.6.0", m.VERSION)
  local n = 0
  for _ in pairs(fake.actions) do n = n + 1 end
  check("setup registers 7 actions", n == 7, n)
  for _, name in ipairs({ "workflow_open", "workflow_canvas", "workflow_run", "workflow_gates", "workflow_needs_you", "workflow_focus_blocked", "workflow_return_canvas" }) do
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

  -- env option: extra variables for execs and panes; the module's own keys win.
  fake = new_fake()
  fake.current_session = "session:mine"
  fixture_sessions(fake)
  fake.exec_handler = function() return { ok = true, code = 0, stdout = status_json({}), stderr = "" } end
  set_runs_index(state, { r1 = { run_id = "r1", status = "active" } })
  load_module(fake).setup({ bin = BIN, state_dir = state, server = "unix:///tmp/iso/rex.sock",
    env = { REX_WF_PROVIDERS = "codex", REX_SERVER = "unix:///elsewhere", BAD = 1 } })
  fake.actions.workflow_gates.run(CTX, {})
  local xenv = fake.execs[1] and fake.execs[1].opts.env or {}
  check("env: exec gets extra var", xenv.REX_WF_PROVIDERS == "codex", xenv.REX_WF_PROVIDERS)
  check("env: server option wins", xenv.REX_SERVER == "unix:///tmp/iso/rex.sock", xenv.REX_SERVER)
  check("env: non-string values ignored", xenv.BAD == nil, xenv.BAD)
  check("env: exec still drops REX_WF_RUN", xenv.REX_WF_RUN == false)
  fake.actions.workflow_open.run(CTX, { cwd = "/repo" })
  local oenv = fake.windows[1] and fake.windows[1].layout.block.options.env or {}
  check("env: pane gets extra var", oenv.REX_WF_PROVIDERS == "codex", oenv.REX_WF_PROVIDERS)

  fake = new_fake()
  fake.current_session = "session:mine"
  fixture_sessions(fake)
  load_module(fake).setup({ bin = BIN })
  fake.actions.workflow_open.run(CTX, { cwd = "/repo" })
  check("server: unset → no pane env", fake.windows[1].layout.block.options.env == nil)
end

do -- PATH: node, then the recorded folders, the server's PATH, the usual install folders (never twice)
  local fake = new_fake()
  fake.current_session = "session:mine"
  fixture_sessions(fake)
  load_module(fake).setup({ bin = BIN, node = "/opt/node/bin/node", path = "/Users/me/.local/bin:/Applications/Rex Server.app/Contents/MacOS" })
  fake.actions.workflow_open.run(CTX, { cwd = "/repo" })
  local path = fake.windows[1].layout.block.options.env.PATH
  local want = "/opt/node/bin:/Users/me/.local/bin:/Applications/Rex Server.app/Contents/MacOS:"
  check("path: node then recorded folders", path:sub(1, #want) == want, path)
  local seen, dup = {}, nil
  for dir in path:gmatch("[^:]+") do
    if seen[dir] then dup = dir end
    seen[dir] = true
  end
  check("path: no folder twice", dup == nil, dup)
  local lost = nil
  for dir in (os.getenv("PATH") or "/usr/bin"):gmatch("[^:]+") do
    if not seen[dir] then lost = dir end
  end
  check("path: server PATH kept", lost == nil, lost)
  check("path: install folders added", seen["/opt/homebrew/bin"] and seen["/usr/local/bin"], path)

  fake = new_fake()
  fake.current_session = "session:mine"
  fixture_sessions(fake)
  load_module(fake).setup({ bin = BIN, path = "/x/bin" })
  fake.actions.workflow_open.run(CTX, { cwd = "/repo" })
  local p2 = fake.windows[1].layout.block.options.env.PATH
  check("path: recorded folders alone also set PATH", p2:sub(1, #"/x/bin:") == "/x/bin:", p2)

  -- Review finding: node's folder (Homebrew, with an older codex) went first even when the
  -- recorded folders, in the user's PATH order, put ~/.local/bin (the newer codex) ahead of it.
  fake = new_fake()
  fake.current_session = "session:mine"
  fixture_sessions(fake)
  load_module(fake).setup({ bin = BIN, node = "/opt/homebrew/bin/node", path = "/Users/me/.local/bin:/opt/homebrew/bin" })
  fake.actions.workflow_open.run(CTX, { cwd = "/repo" })
  local p3 = fake.windows[1].layout.block.options.env.PATH
  local want3 = "/Users/me/.local/bin:/opt/homebrew/bin:"
  check("path: recorded node folder keeps its PATH place", p3:sub(1, #want3) == want3, p3)
end

do -- open and canvas refuse a session on another host (they would run a local binary there)
  for _, action in ipairs({ "workflow_open", "workflow_canvas" }) do
    local fake = new_fake()
    fake.current_session = "session:mine"
    fixture_sessions(fake)
    load_module(fake).setup({ bin = BIN })
    local res = fake.actions[action].run({ session_id = "session:mine", block_id = "block:me", server = "remote" }, { cwd = "/repo" })
    check(action .. ": other host → refused", res.failed == true and res.message:find("another host", 1, true) ~= nil, res.message)
    check(action .. ": other host → no window", #fake.windows == 0 and #fake.focused == 0 and #fake.execs == 0)
  end
end

do -- without rex.json an active run is unreadable: say so, never "nothing needs you"
  local state = DIR .. "/state-gates"
  set_runs_index(state, { r1 = { run_id = "r1", status = "active" } })
  local fake = new_fake()
  fake.rex.json = nil
  load_module(fake).setup({ bin = BIN, state_dir = state })
  for _, name in ipairs({ "workflow_gates", "workflow_needs_you", "workflow_focus_blocked" }) do
    local ok, err = pcall(fake.actions[name].run, CTX, {})
    check("older Rex: missing json (" .. name .. ")", not ok and tostring(err):find("rex.json", 1, true) ~= nil and #fake.picks == 0, err)
  end
end

do -- two gates: pick, focus the run's canvas in its own session, switch app, decide nothing
  local state = DIR .. "/state-gates"
  set_runs_index(state, { r1 = { run_id = "r1", status = "active" }, r2 = { run_id = "r2", status = "active" } })
  local fake = new_fake()
  fixture_sessions(fake)
  fake.exec_handler = function(argv)
    if argv[2] == "focus" then return fixture_focus({ "block:canvas1" }) end
    return { ok = true, code = 0, stdout = status_json(fixture_runs()), stderr = "" }
  end
  fake.pick_answers = { "2" }
  load_module(fake).setup({ bin = BIN, state_dir = state, node = "/opt/node/bin/node" })
  local res = fake.actions.workflow_gates.run(CTX, {})
  check("gates: status and exact focus", #fake.execs == 2, #fake.execs)
  check("gates: exact focus argv", argv_str(fake.execs[2].argv) == BIN .. " focus --run r1 --node land_gate --iter 2 --pending-gate", argv_str(fake.execs[2].argv))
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
  fake.exec_handler = function(argv)
    if argv[2] == "focus" then return fixture_focus() end
    return { ok = true, code = 0, stdout = status_json(runs), stderr = "" } end
  load_module(fake).setup({ bin = BIN, state_dir = state })
  local res = fake.actions.workflow_gates.run(CTX, {})
  check("gates: single gate skips the picker", #fake.picks == 0)
  check("gates: opens canvas window", #fake.windows == 1 and res.opened == true)
  local cmd = fake.windows[1].layout.block.options.command
  check("gates: canvas --run argv", argv_str(cmd) == BIN .. " canvas --run r1 --node plan_gate --iter 1 --pending-gate", argv_str(cmd))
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
do -- a cross-run choice became stale, so refresh and let the user choose again
  local state = DIR .. "/state-gates"
  local fake = new_fake()
  fixture_sessions(fake)
  fake.pick_answers = { "5", "1" }
  local reads = 0
  fake.exec_handler = function(argv)
    if argv[2] == "focus" then
      if argv[4] == "r2" then return fixture_focus(nil, "stale") end
      return fixture_focus({ "block:canvas1" })
    end
    reads = reads + 1
    local runs = fixture_runs()
    if reads == 1 then
      runs[2].repo = "/another/repository"
      runs[2].nodes[1] = { id = "other_gate", type = "gate", status = "waiting on you", iter = 7, detail = "rejected in the prior round" }
    end
    return { ok = true, stdout = status_json(runs) }
  end
  load_module(fake).setup({ bin = BIN, state_dir = state })
  local action = fake.actions.workflow_needs_you.run
  local res = action(CTX, {})
  check("needs you: initial picker has both repositories", fake.picks[1].items[5].subtitle:find("/another/repository · solo · your decision → r2/other_gate · iter 7", 1, true) ~= nil)
  check("needs you: previous note is hidden", fake.picks[1].items[5].subtitle:find("rejected in the prior round", 1, true) == nil)
  check("needs you: refreshed after stale", reads == 2 and #fake.picks == 2 and #fake.picks[2].items == 4)
  check("needs you: explicit second choice", res.node == "coder" and res.iter == 1 and #fake.focused == 1)
  local remote = action({ server = "ssh://other" }, {})
  check("needs you: remote refused before local status", remote.failed == true and reads == 2)
end

-- workflow_return_canvas

do
  local state = DIR .. "/state-return"
  local file = state .. "/canvas-returns.json"
  local function record(target, block, session, node)
    return { target = target, block_id = block, session_id = session, window_id = "window:c1", run_id = "r1", selected_node = node, at = "2026-12-21T12:00:00Z" }
  end
  local function go(returns, ctx, no_switch)
    local fake = new_fake()
    fixture_sessions(fake)
    if no_switch then fake.rex.client.queue = function() error("no client") end end
    fake.sessions["session:other"][2] = { block_id = "block:canvas2", label = "rex-wf canvas", placement = "placed", window_id = "window:c2" }
    write_file(file, returns)
    load_module(fake).setup({ bin = BIN, state_dir = state })
    return fake.actions.workflow_return_canvas.run(ctx or CTX, {}), fake
  end
  local both = real_json.encode({ version = 1, returns = {
    record("block:rev", "block:canvas2", "session:other", "reviewer"),
    record("block:me", "block:canvas1", "session:run1", "coder"),
  } })

  local res, fake = go(both)
  check("return: the canvas that opened this pane, not the newest", res.block_id == "block:canvas1" and res.node == "coder" and res.run_id == "r1", res.block_id)
  check("return: focuses exactly that canvas", #fake.focused == 1 and fake.focused[1].block_id == "block:canvas1" and fake.focused[1].session_id == "session:run1")
  check("return: attached to the other session only for the focus", fake.attached["session:run1"] == nil and fake.attached["session:mine"] == true)
  check("return: switches the invoking app", #fake.queued == 1 and fake.queued[1].args.session_id == "session:run1" and fake.queued[1].args.window_id == "window:c1")
  check("return: runs nothing and opens nothing", #fake.execs == 0 and #fake.windows == 0)

  res, fake = go(both, { session_id = "session:run1", block_id = "block:rev" })
  check("return: another pane goes to its own canvas", res.block_id == "block:canvas2" and res.node == "reviewer", res.block_id)

  res, fake = go(both, { session_id = "session:run1", block_id = "block:unknown" })
  check("return: from any other pane, the canvas left last", res.block_id == "block:canvas2", res.block_id)

  res, fake = go(real_json.encode({ version = 1, returns = { record("block:me", "block:canvas1", "session:mine", "coder") } }))
  check("return: a canvas moved to another session is still found", res.block_id == "block:canvas1" and fake.focused[1].session_id == "session:run1")

  res, fake = go(real_json.encode({ version = 1, returns = { record("block:me", "block:gone", "session:run1", "coder") } }))
  check("return: a closed canvas is refused", res.failed == true and res.message:find("no longer exists", 1, true) ~= nil and #fake.focused == 0, res.message)

  res, fake = go(both, nil, true)
  check("return: no session switch → the other session's focus is untouched", res.failed == true and res.message:find("switching to it failed", 1, true) ~= nil and #fake.focused == 0, res.message)

  res, fake = go("{}")
  check("return: nothing recorded", res.failed == true and res.message:find("no canvas to return to", 1, true) ~= nil and #fake.focused == 0, res.message)

  res, fake = go(both, { server = "ssh://other", session_id = "session:mine", block_id = "block:me" })
  check("return: a session on another host is refused", res.failed == true and #fake.focused == 0)
end

---------------------------------------------------------------------------------------------------
-- workflow_focus_blocked

do
  local state = DIR .. "/state-gates"
  local fake = new_fake()
  fixture_sessions(fake)
  fake.exec_handler = function(argv)
    if argv[2] == "focus" then return fixture_focus({ "block:canvas1" }) end
    return { ok = true, code = 0, stdout = status_json(fixture_runs()), stderr = "" } end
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
    check("focus: only status or focus is executed", e.argv[2] == "status" or e.argv[2] == "focus", argv_str(e.argv))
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
-- workflow_run (M5b: source → preview → agents / panes → task → confirmation → Start or Save)

local REPO = "/Users/me/my repo"
-- launcherArgv's script in src/cli/launch.ts, written out again so drift on either side fails.
local LAUNCHER = '"$0" "$@"; s=$?; if [ "$s" -eq 0 ]; then exit 0; fi; echo; echo "rex-wf: run failed (exit $s). Close this pane when done."; exec "${SHELL:-/bin/zsh}" -l'

local TEMPLATE_NODES = {
  solo = { "worker" },
  pair = { "coder", "reviewer" },
  discuss = { "agent_a", "agent_b" },
  panel = { "panel_1", "panel_2", "panel_3", "synthesize" },
  team = { "planner", "coder_1", "coder_2", "reviewer" },
  gated = { "planner", "coder_1", "coder_2", "reviewer" },
  race = { "coder_1", "coder_2", "coder_3", "judge" },
  lead = { "lead", "researcher", "helper_1", "helper_2" },
}
local HAS_TESTS = { solo = true, pair = true, team = true, gated = true, race = true, lead = true }

local PANES = {
  { block_id = "block:p1", session_id = "session:a", session_label = "work", label = "claude", foreground = "claude", provider = "claude", state = "idle" },
  { block_id = "block:p2", session_id = "session:a", session_label = "work", label = "codex", foreground = "codex", provider = "codex", state = "working" },
  { block_id = "block:p3", session_id = "session:x", label = "fake agent", foreground = "/usr/local/bin/node", app = "fake", state = "idle" },
}

local function pane_by_block(list, block)
  for _, p in ipairs(type(list) == "table" and list or PANES) do
    if p.block_id == block then return p end
  end
  return nil
end

-- A fake `rex-wf preview … --json` that reflects its flags: --coders in the summary, --attach and
-- --bind in the attach slots (unbound → not ready; the slot follows the bound pane's agent unless
-- --role names one), --param test_cmd in the tests, and a plan_sha that changes with every flag.
local function fake_preview(argv, o)
  local spec = argv[3]
  local coders, binds, params, attach, roles = nil, {}, {}, false, {}
  local flags = {}
  for i = 4, #argv do
    local a = argv[i]
    if a ~= "--json" then flags[#flags + 1] = a end
    coders = a:match("^%-%-coders=(.*)$") or coders
    local bk, bv = a:match("^%-%-bind=([^=]+)=(.*)$")
    if bk then binds[bk] = bv end
    local pk, pv = a:match("^%-%-param=([^=]+)=(.*)$")
    if pk then params[pk] = pv end
    local rk, rv = a:match("^%-%-role=([^=]+)=(.*)$")
    if rk then roles[rk] = rv end
    if a == "--attach" then attach = true end
  end
  local t = spec:match("^template:(.+)$")
  local name = t or spec:match("^workflow:(.+)$") or spec
  local nodes = TEMPLATE_NODES[t or "solo"]
  local slots = attach and { "agent_a", "agent_b" } or {}
  if t == "panel" and attach then
    -- One slot per --coders entry, else per bound pane; the synthesis reuses a slot unless it is "new".
    local n = 0
    for _ in (coders or ""):gmatch("[^,]+") do n = n + 1 end
    while n == 0 or (coders == nil and binds["panel_" .. (n + 1)] ~= nil) do n = n + 1 end
    slots, nodes = {}, {}
    for i = 1, n do slots[i], nodes[i] = "panel_" .. i, "panel_" .. i end
  end
  local is_slot = {}
  for _, s in ipairs(slots) do is_slot[s] = true end
  local p = {
    version = 1, ok = true, repo = o.not_repo and "/real/Projects" or REPO,
    workspace_kind = o.not_repo and "non-git" or nil,
    location = o.not_repo and "mac · ~/Projects · non-Git directory" or nil,
    source = { kind = t and "template" or "file", name = name },
    workflow = { name = name, lands_code = HAS_TESTS[t or "solo"] == true },
    providers = {
      detected = o.detected or {
        { provider = "claude", installed = true, path = "/bin/claude" },
        { provider = "agy", installed = false },
        { provider = "codex", installed = true, path = "/bin/codex" },
      },
      used = { "claude" }, missing = {},
    },
    roles = {}, attach = {}, diagnostics = {}, args = {},
    params = { declared = {}, effective = {} },
    tests = { status = "none", reason = "no test step" },
    workflow_json = { name = name, nodes = {} },
  }
  if not o.no_plan_sha then p.plan_sha = "plan:" .. spec .. ":" .. table.concat(flags, " ") end
  local first_coder = coders and coders:match("^([^,]+)") or nil
  for _, n in ipairs(nodes) do
    local slot = is_slot[n] and n or nil
    local pane = slot and binds[slot] and pane_by_block(o.panes, binds[slot]) or nil
    local prov = roles[n] or (pane and pane.provider) or first_coder or "claude"
    p.roles[#p.roles + 1] = { node = n, provider = prov, agent = prov, placement = slot and "attach" or "worktree", session = "new", slot = slot }
    p.workflow_json.nodes[#p.workflow_json.nodes + 1] = { id = n, type = "agent" }
  end
  if HAS_TESTS[t or "solo"] then
    p.workflow_json.nodes[#p.workflow_json.nodes + 1] = { id = "test", type = "shell", role = "test", cmd = o.test_raw or "{{params.test_cmd}}" }
    for k, v in pairs(o.declared or {}) do p.params.declared[k] = v end
    local cmd = params.test_cmd or "true"
    p.params.declared.test_cmd = "true"
    p.params.effective.test_cmd = cmd
    if cmd == "" or cmd == "true" then
      p.tests = { node = "test", cmd = cmd, status = "skipped", reason = "no test command (test_cmd=\"" .. cmd .. "\")" }
    else
      p.tests = { node = "test", cmd = cmd, status = "planned", reason = "runs before landing" }
    end
  end
  if attach then
    for _, slot in ipairs(slots) do
      p.attach[#p.attach + 1] = { slot = slot, nodes = { slot }, block_id = binds[slot], status = binds[slot] and "ok" or "unbound" }
      if not binds[slot] then
        p.ok = false
        p.diagnostics[#p.diagnostics + 1] = { level = "error", code = "attach_unbound", message = "attach slot " .. slot .. " is not bound" }
      end
    end
  end
  p.summary = name .. " · " .. (coders or "default") .. (attach and " · open panes" or "") .. " · " .. p.tests.status
  if o.mutate then o.mutate(p) end
  return real_json.encode(p), p.ok and 0 or 1
end

-- A fake whose execs answer like git, ls and rex-wf (preview / panes / new). o: workflows (ls
-- output; nil = no .rex-wf), repo, panes (list, or function(call n) → list), preview_error,
-- new_result, detected, mutate, session_state (make the run's session appear on the 2nd sleep).
local function run_fake(o)
  o = o or {}
  local fake = new_fake()
  fake.ran = {}
  local panes_calls = 0
  local sleeps = 0
  fake.exec_handler = function(argv, opts)
    if argv[1] == "git" then
      if o.not_repo then return { ok = false, code = 128, stdout = "", stderr = "fatal: not a git repository" } end
      return { ok = true, code = 0, stdout = (o.repo or REPO) .. "\n", stderr = "" }
    elseif argv[1] == "/bin/pwd" then
      return { ok = true, code = 0, stdout = "/real/Projects\n", stderr = "" }
    elseif argv[1] == "/bin/ls" then
      if o.workflows == nil then return { ok = false, code = 1, stdout = "", stderr = "No such file or directory" } end
      return { ok = true, code = 0, stdout = o.workflows, stderr = "" }
    end
    -- rex-wf run on the configured node (`<node> <flag> <entry> <args...>`) answers like bin.
    if o.cli_prefix ~= nil and argv[1] == o.cli_prefix[1] then
      local n = { BIN }
      for i = #o.cli_prefix + 1, #argv do n[#n + 1] = argv[i] end
      argv = n
    end
    if argv[1] == "/bin/sleep" then
      sleeps = sleeps + 1
      if sleeps == 2 and o.session_state then
        for _, a in ipairs(fake.windows[1].layout.block.options.command) do
          local id = a:match("^%-%-run%-id=(.+)$")
          if id then set_runs_index(o.session_state, { [id] = { run_id = id, status = "active", rex_session = "session:new" } }) end
        end
      end
      return { ok = true, code = 0, stdout = "", stderr = "" }
    elseif argv[1] == BIN then
      fake.ran[#fake.ran + 1] = argv[2]
      if argv[2] == "preview" then
        if o.preview_error then return { ok = false, code = 2, stdout = "", stderr = o.preview_error } end
        local text, code = fake_preview(argv, o)
        return { ok = code == 0, code = code, stdout = text, stderr = "" }
      elseif argv[2] == "panes" then
        panes_calls = panes_calls + 1
        local list = o.panes or {}
        if type(list) == "function" then list = list(panes_calls) end
        return { ok = true, code = 0, stdout = real_json.encode(list), stderr = "" }
      elseif argv[2] == "new" then
        return o.new_result or { ok = true, code = 0, stdout = "wrote it\n", stderr = "" }
      end
    end
    return { ok = false, code = 127, stdout = "", stderr = "unexpected " .. argv_str(argv) }
  end
  return fake
end

-- rex-wf execs with this subcommand.
local function cli_execs(fake, sub)
  local out = {}
  for _, e in ipairs(fake.execs) do
    if e.argv[1] == BIN and e.argv[2] == sub then out[#out + 1] = e end
  end
  return out
end

local function ids(items)
  local out = {}
  for i, it in ipairs(items or {}) do out[i] = it.id end
  return table.concat(out, ",")
end

local function started_nothing(fake)
  return #fake.windows == 0 and #cli_execs(fake, "run") == 0 and #cli_execs(fake, "new") == 0
end

local function run_with(o, setup_opts, ctx, args)
  local fake = run_fake(o)
  if o.pwd then fake.pwd = o.pwd end
  fake.pick_answers = o.picks or {}
  fake.input_answers = o.inputs or {}
  if o.pick_reason then fake.pick_reason = o.pick_reason end
  if o.input_reason then fake.input_reason = o.input_reason end
  local opts = { bin = BIN, state_dir = DIR .. "/state-run", switch_wait = 0 }
  for k, v in pairs(setup_opts or {}) do opts[k] = v end
  load_module(fake).setup(opts)
  local res = fake.actions.workflow_run.run(ctx or CTX, args or { cwd = REPO })
  return res, fake
end

do -- the action takes the scripted args of the design
  local fake = new_fake()
  load_module(fake).setup({ bin = BIN })
  local a = fake.actions.workflow_run.args or {}
  for _, k in ipairs({ "cwd", "workflow", "preset", "coders", "test_cmd", "input", "confirm", "save_as", "attach", "synthesizer", "bind", "bind_a", "bind_b" }) do
    check("run: arg " .. k, a[k] == "string?", tostring(a[k]))
  end
end

do -- host check: a session on another server is refused before any lookup or exec
  local res, fake = run_with({ workflows = "solo.json\n" }, nil, { session_id = "session:mine", block_id = "block:me", server = "remote" }, {})
  check("run: other host → message", res.message ~= nil and res.message:find("another host", 1, true) ~= nil and res.failed == true, res.message)
  check("run: other host → no exec", #fake.execs == 0, #fake.execs)
  check("run: other host → no pwd call", #fake.calls == 0, #fake.calls)
  check("run: other host → nothing started", started_nothing(fake))
end

do -- fresh repo (no .rex-wf): presets are offered; nobody to answer the first pick → failed
  local res, fake = run_with({ pick_reason = "no_client" }, nil, CTX, { cwd = REPO .. "/sub" })
  check("run: fresh repo → presets", #fake.picks == 1 and ids(fake.picks[1].items) == "solo,pair,discuss,panel,more,sample", ids(fake.picks[1] and fake.picks[1].items))
  check("run: preset titles", fake.picks[1].items[1].title == "Solo" and fake.picks[1].items[5].title == "More templates…" and fake.picks[1].items[6].title == "Try a sample run")
  check("run: no_client first pick → failed", res.failed == true and res.cancelled == false and res.reason == "no_client", tostring(res.reason))
  check("run: no_client first pick → no preview", #fake.ran == 0, #fake.ran)
  check("run: no_client first pick → nothing started", started_nothing(fake))
end

do -- not a git repo: told so, nothing run
  local res, fake = run_with({ not_repo = true }, nil, CTX, { cwd = "/tmp/x" })
  check("run: not a repo → message", res.message ~= nil and res.message:find("not inside a git repository", 1, true) ~= nil, res.message)
  check("run: not a repo → no rex-wf exec", #fake.ran == 0)
  check("run: not a repo → nothing started", started_nothing(fake))
end

do -- Solo, interactively: provider pick, task, Start → launcher window that closes on success
  local state = DIR .. "/state-run"
  set_runs_index(state, {})
  local task = "fix the \"login\" bug; rm -rf $HOME"
  local res, fake = run_with({
    workflows = "pair.json\nsolo.json\nnotes.txt\n",
    pwd = "file://myhost/Users/me/my%20repo/sub",
    picks = { "solo", "codex", "start" },
    inputs = { task },
    session_state = state,
  }, { node = "/opt/node/bin/node", switch_wait = 12 }, CTX, {})
  check("solo: pwd decoded and git root used", res.repo == REPO, res.repo)
  check("solo: git ran in the decoded pwd", fake.execs[1].argv[3] == "/Users/me/my repo/sub", fake.execs[1].argv[3])
  local first = fake.picks[1]
  check("solo: saved workflows, then presets", ids(first.items) == "wf1,wf2,solo,pair,discuss,panel,more,sample", ids(first.items))
  check("solo: saved workflow rows", first.items[1].title == "pair" and first.items[2].title == "solo")
  local pv = cli_execs(fake, "preview")
  check("solo: two previews (before and after the provider pick)", #pv == 2, #pv)
  check("solo: first preview argv", argv_str(pv[1].argv) == BIN .. " preview template:solo --json", argv_str(pv[1].argv))
  check("solo: preview runs in the repo", pv[1].opts.cwd == REPO, pv[1].opts.cwd)
  check("solo: preview drops REX_WF_RUN", pv[1].opts.env.REX_WF_RUN == false)
  check("solo: preview has a short timeout", pv[1].opts.timeout ~= nil and pv[1].opts.timeout <= 15, pv[1].opts.timeout)
  check("solo: provider pick lists installed providers", ids(fake.picks[2].items) == "claude,codex", ids(fake.picks[2].items))
  check("solo: second preview has --coders", argv_str(pv[2].argv) == BIN .. " preview template:solo --coders=codex --json", argv_str(pv[2].argv))
  check("solo: asked for the task", #fake.inputs == 1 and fake.inputs[1].title == "Task for solo", fake.inputs[1] and fake.inputs[1].title)
  local confirm = fake.picks[3]
  check("solo: confirmation titled with the summary", confirm.title == "solo · codex · skipped", confirm.title)
  check("solo: confirmation items", ids(confirm.items) == "start,role:worker,edit,save,cancel", ids(confirm.items))
  check("solo: Start shows the tests line", confirm.items[1].subtitle:find("tests: SKIPPED", 1, true) == 1, confirm.items[1].subtitle)
  check("solo: role row names the agent", confirm.items[2] ~= nil and confirm.items[2].title == "worker → Codex · new worktree", confirm.items[2] and confirm.items[2].title)
  check("solo: one window", #fake.windows == 1)
  local w = fake.windows[1]
  local opts = w.layout.block.options
  local cmd = opts.command
  check("solo: launcher script", cmd[1] == "/bin/sh" and cmd[2] == "-c" and cmd[3] == LAUNCHER, cmd[3])
  check("solo: launcher bin", cmd[4] == BIN, cmd[4])
  check("solo: run argv", argv_str({ cmd[5], cmd[6], cmd[7] }) == "run template:solo --coders=codex", argv_str(cmd))
  check("solo: run pinned to the confirmed plan", cmd[8] == "--expect-plan=plan:template:solo:--coders=codex", cmd[8])
  check("solo: --run-id one entry", cmd[9] == "--run-id=" .. tostring(res.run_id), cmd[9])
  check("solo: task passed verbatim as --input=", cmd[10] == "--input=" .. task and #cmd == 10, cmd[10])
  check("solo: task never in the script", cmd[3]:find("rm -rf", 1, true) == nil)
  check("solo: run id shape", res.run_id:match("^solo%-%d%d%d%d%-%d%d%d%d%-[a-z0-9][a-z0-9][a-z0-9][a-z0-9]$") ~= nil, res.run_id)
  check("solo: closes on success (keep_open false)", opts.exit == nil)
  check("solo: window cwd is the repo", opts.cwd == REPO, opts.cwd)
  check("solo: window labels", w.window_label == "rex-wf run" and w.layout.block.label == "rex-wf run " .. res.run_id)
  check("solo: pane PATH has node", opts.env ~= nil and opts.env.PATH:find("/opt/node/bin:", 1, true) == 1)
  check("solo: waited for the session", res.rex_session == "session:new", res.rex_session)
  check("solo: switched to the run session", #fake.queued == 1 and fake.queued[1].name == "session.select" and fake.queued[1].args.session_id == "session:new")
  check("solo: result", res.workflow == "solo" and res.source == "template:solo" and argv_str(res.args) == "template:solo --coders=codex", argv_str(res.args or {}))
  check("solo: rex-wf ran only previews", argv_str(fake.ran) == "preview preview", argv_str(fake.ran))

  -- Scripted from `rex do` (no client): started, but no session switch is queued (it would fail).
  set_runs_index(state, {})
  res, fake = run_with({ session_state = state }, { switch_wait = 12 },
    { session_id = "session:mine", block_id = "block:me", client_id = "client:cli", origin = "api" },
    { cwd = REPO, preset = "solo", coders = "codex", input = "t", confirm = "start" })
  check("solo scripted: started", res.run_id ~= nil and res.rex_session == "session:new", res.rex_session)
  check("solo scripted: rex do (origin api) → no session switch queued", #fake.queued == 0, #fake.queued)
end

do -- every prompt answered by args: no prompt, one preview; a task starting with "-" stays verbatim
  local res, fake = run_with({}, nil, CTX, { cwd = REPO, preset = "solo", coders = "codex", test_cmd = "pnpm test", input = "- fix the login bug\n- add tests", confirm = "start" })
  check("scripted: no prompts", #fake.picks == 0 and #fake.inputs == 0, #fake.picks .. "/" .. #fake.inputs)
  check("scripted: one preview", argv_str(fake.ran) == "preview", argv_str(fake.ran))
  local cmd = #fake.windows == 1 and fake.windows[1].layout.block.options.command or {}
  check("scripted: run argv", argv_str({ cmd[5], cmd[6], cmd[7], cmd[8] }) == "run template:solo --coders=codex --param=test_cmd=pnpm test", argv_str(cmd))
  check("scripted: expect-plan after the launch args", cmd[9] == "--expect-plan=plan:template:solo:--coders=codex --param=test_cmd=pnpm test", cmd[9])
  check("scripted: dash task verbatim", cmd[11] == "--input=- fix the login bug\n- add tests", cmd[11])
  check("scripted: started", res.run_id ~= nil)

  -- An older rex-wf whose preview has no plan_sha: run without --expect-plan (it would reject the flag).
  res, fake = run_with({ no_plan_sha = true }, nil, CTX, { cwd = REPO, preset = "solo", coders = "codex", input = "x", confirm = "start" })
  cmd = #fake.windows == 1 and fake.windows[1].layout.block.options.command or {}
  check("no plan_sha: no --expect-plan", res.run_id ~= nil and argv_str(cmd):find("expect-plan", 1, true) == nil, argv_str(cmd))
  check("no plan_sha: run-id follows the launch args", cmd[8] == "--run-id=" .. tostring(res.run_id), cmd[8])
end

do -- cancel (or Esc) at each step: no run, no new, no window
  local steps = {
    { "source pick", { picks = {} } },
    { "more templates", { picks = { "more" } } },
    { "discuss mode", { picks = { "discuss" } } },
    { "provider pick", { picks = { "pair" } } },
    { "pane pick", { picks = { "discuss", "open" }, panes = PANES } },
    { "second pane pick", { picks = { "discuss", "open", "1" }, panes = PANES } },
    { "task input", { picks = { "solo", "claude" } } },
    { "confirmation", { picks = { "solo", "claude" }, inputs = { "t" } } },
    { "Cancel item", { picks = { "solo", "claude", "cancel" }, inputs = { "t" } } },
    { "edit settings", { picks = { "solo", "claude", "edit" }, inputs = { "t" } } },
    { "edit test command", { picks = { "solo", "claude", "edit", "codex" }, inputs = { "t" } } },
    { "save name", { picks = { "solo", "claude", "save" }, inputs = { "t" } } },
    { "gone pane re-pick", { picks = { "discuss", "open", "1", "1", "start" }, inputs = { "t" }, panes = function(n) if n == 1 then return PANES end return { PANES[3] } end } },
  }
  for _, s in ipairs(steps) do
    local res, fake = run_with(s[2])
    check("cancel at " .. s[1] .. " → cancelled", res.cancelled == true and res.failed == nil, tostring(res.reason) .. " " .. tostring(res.message))
    check("cancel at " .. s[1] .. " → nothing started", started_nothing(fake))
  end
  local res, fake = run_with({ picks = { "solo", "claude", "edit" }, inputs = { "t" } })
  check("edit cancelled → back to the confirmation", #fake.picks == 5 and fake.picks[5].title == fake.picks[3].title, #fake.picks)
  check("edit cancelled → no new preview", #cli_execs(fake, "preview") == 2)
end

do -- Save as workflow: `rex-wf new <template> <flags> --out <repo>/.rex-wf/workflows/<name>.json`
  local res, fake = run_with({ picks = { "pair", "codex", "save" }, inputs = { "the task", "mypair" } })
  local new = cli_execs(fake, "new")
  local file = REPO .. "/.rex-wf/workflows/mypair.json"
  check("save: one new exec", #new == 1, #new)
  check("save: new argv", new[1] and argv_str(new[1].argv) == BIN .. " new pair --coders=codex --out " .. file, new[1] and argv_str(new[1].argv))
  check("save: in the repo", new[1] and new[1].opts.cwd == REPO)
  check("save: name prompt defaults to the template", fake.inputs[2].value == "pair", fake.inputs[2].value)
  check("save: result", res.saved == file and res.workflow == "mypair" and res.message:find("saved", 1, true) ~= nil, res.message)
  check("save: no window, no run", #fake.windows == 0 and #cli_execs(fake, "run") == 0)

  res, fake = run_with({}, nil, CTX, { cwd = REPO, preset = "solo", coders = "claude", test_cmd = "make test", input = "x", confirm = "save", save_as = "s1" })
  new = cli_execs(fake, "new")
  check("save scripted: new argv", new[1] and argv_str(new[1].argv) == BIN .. " new solo --coders=claude --param=test_cmd=make test --out " .. REPO .. "/.rex-wf/workflows/s1.json", new[1] and argv_str(new[1].argv))
  check("save scripted: only the inform pick", #fake.picks == 1 and res.saved ~= nil)

  res, fake = run_with({ new_result = { ok = false, code = 1, stdout = "", stderr = "rex-wf new: x already exists (pass --force to overwrite)\n" } }, nil, CTX,
    { cwd = REPO, preset = "solo", coders = "claude", input = "x", confirm = "save", save_as = "s1" })
  check("save: refused overwrite → failed with stderr", res.failed == true and res.message:find("already exists", 1, true) ~= nil, res.message)
  check("save: refused → no window", #fake.windows == 0)

  res, fake = run_with({}, nil, CTX, { cwd = REPO, preset = "solo", coders = "claude", input = "x", confirm = "save", save_as = "../evil" })
  check("save: bad name refused before exec", res.failed == true and #cli_execs(fake, "new") == 0, res.message)

  res, fake = run_with({ workflows = "mine.json\n", picks = { "wf1" }, inputs = { "t" } })
  check("save: not offered for a saved workflow", fake.picks[2] ~= nil and ids(fake.picks[2].items) == "start,role:worker,edit,cancel", fake.picks[2] and ids(fake.picks[2].items))
  check("save: saved workflow previewed by name", argv_str(cli_execs(fake, "preview")[1].argv) == BIN .. " preview workflow:mine --json")
  check("save: no provider pick for a saved workflow", #fake.picks == 2)
end

do -- the repo's last choice comes first; picking it skips the provider pick
  local state = DIR .. "/state-last"
  write_file(state .. "/choices.json", real_json.encode({
    [REPO] = { source = "template:solo", coders = { "codex" }, params = { test_cmd = "pnpm test" }, at = "2026-12-01T00:00:00Z" },
    ["/other"] = { source = "template:panel", at = "2026-12-01T00:00:00Z" },
  }))
  local res, fake = run_with({ workflows = "mine.json\n", picks = { "last", "start" }, inputs = { "again" } }, { state_dir = state })
  local items = fake.picks[1].items
  check("last: listed first", items[1].id == "last" and ids(items) == "last,wf1,solo,pair,discuss,panel,more,sample", ids(items))
  check("last: label", items[1].title == "Last: Solo (codex)", items[1].title)
  local pv = cli_execs(fake, "preview")
  check("last: previewed with its flags", #pv == 1 and argv_str(pv[1].argv) == BIN .. " preview template:solo --coders=codex --param=test_cmd=pnpm test --json", pv[1] and argv_str(pv[1].argv))
  check("last: no provider pick", #fake.picks == 2, #fake.picks)
  check("last: started with the same flags", argv_str(res.args or {}) == "template:solo --coders=codex --param=test_cmd=pnpm test", argv_str(res.args or {}))

  res, fake = run_with({ repo = "/elsewhere", picks = {} }, { state_dir = state })
  check("last: other repos' choices not offered", fake.picks[1].items[1].id == "solo", fake.picks[1].items[1].id)

  -- Scripted: preset = "last" reuses the remembered choice with no prompts.
  res, fake = run_with({}, { state_dir = state }, CTX, { cwd = REPO, preset = "last", input = "again", confirm = "start" })
  check("last scripted: no prompts", #fake.picks == 0 and #fake.inputs == 0)
  check("last scripted: same flags", argv_str(res.args or {}) == "template:solo --coders=codex --param=test_cmd=pnpm test", argv_str(res.args or {}))
  res, fake = run_with({ repo = "/elsewhere" }, { state_dir = state }, CTX, { cwd = "/elsewhere", preset = "last", input = "x", confirm = "start" })
  check("last scripted: none remembered → refused", res.failed == true and res.message:find("no last choice", 1, true) ~= nil, res.message)
  check("last scripted: none remembered → nothing started", started_nothing(fake))
end

do -- Discuss with open agents: panes listed once, two distinct picks, re-preview with --bind
  local res, fake = run_with({ picks = { "discuss", "open", "1", "1", "start" }, inputs = { "talk it over" }, panes = PANES })
  check("discuss: mode pick", ids(fake.picks[2].items) == "open,new" and fake.picks[2].items[1].title == "Use open agents" and fake.picks[2].items[2].title == "Start new agents")
  local a = fake.picks[3]
  check("discuss: first pane pick lists every pane", #a.items == 3 and a.title:find("agent_a", 1, true) ~= nil, a.title)
  check("discuss: pane row", a.items[1].title == "claude" and a.items[1].subtitle == "work · claude · idle", a.items[1].subtitle)
  check("discuss: fake-agent row", a.items[3].title == "fake agent" and a.items[3].subtitle == "session:x · fake · idle", a.items[3].subtitle)
  local b = fake.picks[4]
  check("discuss: second pick excludes the first pane", #b.items == 2 and b.items[1].title == "codex" and b.title:find("agent_b", 1, true) ~= nil, b.title)
  check("discuss: no provider pick with open agents", fake.picks[5].title:find("open panes", 1, true) ~= nil, fake.picks[5].title)
  check("discuss: execs", argv_str(fake.ran) == "preview panes preview panes", argv_str(fake.ran))
  local pv = cli_execs(fake, "preview")
  check("discuss: re-preview binds both slots", argv_str(pv[2].argv) == BIN .. " preview template:discuss --attach --bind=agent_a=block:p1 --bind=agent_b=block:p2 --json", argv_str(pv[2].argv))
  local cmd = #fake.windows == 1 and fake.windows[1].layout.block.options.command or {}
  check("discuss: run argv binds", argv_str({ cmd[5], cmd[6], cmd[7], cmd[8], cmd[9] }) == "run template:discuss --attach --bind=agent_a=block:p1 --bind=agent_b=block:p2", argv_str(cmd))
  check("discuss: started", res.run_id ~= nil and res.workflow == "discuss")

  res, fake = run_with({ panes = {} , picks = { "discuss", "open" } })
  check("discuss: no open panes → told how", res.message ~= nil and res.message:find("Start an agent", 1, true) ~= nil, res.message)
  check("discuss: no open panes → nothing started", started_nothing(fake))

  res, fake = run_with({ picks = { "discuss", "new", "codex", "start" }, inputs = { "t" } })
  check("discuss: new agents → provider pick", ids(fake.picks[3].items) == "claude,codex,mix", ids(fake.picks[3].items))
  check("discuss: new agents argv", argv_str(res.args or {}) == "template:discuss --coders=codex", argv_str(res.args or {}))
  check("discuss: new agents → no panes exec", #cli_execs(fake, "panes") == 0)

  res, fake = run_with({ panes = PANES }, nil, CTX, { cwd = REPO, preset = "discuss", attach = "open", bind_a = "block:p1", bind_b = "block:p1", input = "x", confirm = "start" })
  check("discuss scripted: one pane for both slots → refused", res.failed == true and res.message:find("agent_a and agent_b are both bound to pane block:p1", 1, true) ~= nil, res.message)
  check("discuss scripted: one pane for both slots → nothing started", started_nothing(fake) and argv_str(fake.ran) == "preview", argv_str(fake.ran))

  res, fake = run_with({ panes = PANES }, nil, CTX, { cwd = REPO, preset = "discuss", attach = "open", bind_a = "block:p1", bind_b = "block:p2", input = "x", confirm = "start" })
  check("discuss scripted: no prompts", #fake.picks == 0 and #fake.inputs == 0)
  check("discuss scripted: binds from args", argv_str(res.args or {}) == "template:discuss --attach --bind=agent_a=block:p1 --bind=agent_b=block:p2", argv_str(res.args or {}))
  check("discuss scripted: panes re-checked at Start", argv_str(fake.ran) == "preview preview panes", argv_str(fake.ran))
end

do -- a pane gone by Start is re-picked (never the pane bound to the other slot)
  local panes = function(n)
    if n == 1 then return PANES end
    return { PANES[2], PANES[3] }
  end
  local res, fake = run_with({ picks = { "discuss", "open", "1", "1", "start", "1", "start" }, inputs = { "t" }, panes = panes })
  local again = fake.picks[6]
  check("gone: re-pick asked", again ~= nil and again.title:find("gone", 1, true) ~= nil and again.title:find("claude", 1, true) ~= nil, again and again.title)
  check("gone: re-pick excludes the other slot's pane", again ~= nil and #again.items == 1 and again.items[1].title == "fake agent")
  -- Review finding: after the re-pick the run started at once, pinned to a plan nobody confirmed.
  local reconfirm = fake.picks[7]
  check("gone: the new plan is confirmed again", reconfirm ~= nil and ids(reconfirm.items):find("^start,") ~= nil and reconfirm.items[3].title:find("fake agent", 1, true) ~= nil, reconfirm and ids(reconfirm.items))
  check("gone: run binds the new pane", argv_str(res.args or {}) == "template:discuss --attach --bind=agent_a=block:p3 --bind=agent_b=block:p2", argv_str(res.args or {}))
  check("gone: one window", #fake.windows == 1)
  local gcmd = #fake.windows == 1 and fake.windows[1].layout.block.options.command or {}
  check("gone: run pinned to the plan confirmed after the re-pick", gcmd[10] == "--expect-plan=plan:template:discuss:--attach --bind=agent_a=block:p3 --bind=agent_b=block:p2", argv_str(gcmd))
  check("gone: the new pane is previewed again before the start", argv_str(fake.ran) == "preview panes preview panes preview panes", argv_str(fake.ran))

  -- Cancelled at that second confirmation: nothing starts.
  res, fake = run_with({ picks = { "discuss", "open", "1", "1", "start", "1", "cancel" }, inputs = { "t" }, panes = panes })
  check("gone: cancelled re-confirmation → cancelled", res.cancelled == true and res.failed == nil, tostring(res.message))
  check("gone: cancelled re-confirmation → nothing started", started_nothing(fake))

  -- The new pane makes the preview refuse (e.g. it runs another agent): nothing starts.
  local refuse_p3 = function(p)
    for _, a in ipairs(p.attach) do
      if a.block_id == "block:p3" then
        p.ok = false
        p.diagnostics[#p.diagnostics + 1] = { level = "error", code = "attach_wrong_agent", message = "--bind agent_a=block:p3: that pane runs node, not a claude agent" }
      end
    end
  end
  res, fake = run_with({ picks = { "discuss", "open", "1", "1", "start", "1" }, inputs = { "t" }, panes = panes, mutate = refuse_p3 })
  check("gone: refused re-pick → failed", res.failed == true and res.message:find("not a claude agent", 1, true) ~= nil, res.message)
  check("gone: refused re-pick → no window", #fake.windows == 0)
end

do -- Review finding: with several test steps, the confirmation showed only the first command
  local two = function(p)
    p.tests = {
      node = "unit", cmd = "pnpm vitest run --reporter=verbose --coverage packages/core", status = "planned",
      reason = "2 test steps run at the integrated commit before landing",
      nodes = {
        { node = "unit", cmd = "pnpm vitest run --reporter=verbose --coverage packages/core", status = "planned", reason = "runs" },
        { node = "e2e", cmd = "make e2e-against-production-db", status = "planned", reason = "runs" },
        { node = "smoke", cmd = "true", status = "skipped", reason = "no test command" },
      },
    }
  end
  local _, fake = run_with({ workflows = "mine.json\n", picks = { "wf1" }, inputs = { "t" }, mutate = two })
  local c = fake.picks[2]
  check("tests: every step listed", c ~= nil and ids(c.items) == "start,role:worker,test:unit,test:e2e,test:smoke,cancel", c and ids(c.items))
  check("tests: second command shown", c ~= nil and c.items[4] ~= nil and c.items[4].title == "test e2e: make e2e-against-production-db", c and c.items[4] and c.items[4].title)
  check("tests: no-op step marked skipped", c ~= nil and c.items[5] ~= nil and c.items[5].title == "test smoke: skipped (no-op \"true\")", c and c.items[5] and c.items[5].title)
  check("tests: Start says they are listed", c ~= nil and c.items[1].subtitle == "tests: 2 test steps run at the integrated commit before landing (listed below)", c and c.items[1].subtitle)
end

do -- Pick other panes: offered for open agents; picks both slots again and re-previews
  local res, fake = run_with({ picks = { "discuss", "open", "1", "1", "repick", "2", "1", "start" }, inputs = { "t" }, panes = PANES })
  local confirm = fake.picks[5]
  check("repick: offered", confirm ~= nil and ids(confirm.items) == "start,notice,role:agent_a,role:agent_b,repick,save,cancel", confirm and ids(confirm.items))
  check("repick: picks again from every pane", #fake.picks[6].items == 3 and fake.picks[6].title:find("agent_a", 1, true) ~= nil, fake.picks[6] and fake.picks[6].title)
  check("repick: re-previewed with the new panes", argv_str(cli_execs(fake, "preview")[3].argv) == BIN .. " preview template:discuss --attach --bind=agent_a=block:p2 --bind=agent_b=block:p1 --json", argv_str(cli_execs(fake, "preview")[3] and cli_execs(fake, "preview")[3].argv or {}))
  check("repick: started with the new panes", argv_str(res.args or {}) == "template:discuss --attach --bind=agent_a=block:p2 --bind=agent_b=block:p1", argv_str(res.args or {}))

  res, fake = run_with({ picks = { "discuss", "open", "1", "1", "repick" }, inputs = { "t" }, panes = PANES })
  check("repick: cancelled picker → back to the confirmation with the old panes", #fake.picks == 7 and fake.picks[7].title == fake.picks[5].title, #fake.picks)
  check("repick: cancelled → nothing started", res.cancelled == true and started_nothing(fake))

  local wrong = function(p)
    if p.attach[1] and p.attach[1].block_id ~= nil then
      p.ok = false
      p.diagnostics[#p.diagnostics + 1] = { level = "error", code = "attach_wrong_agent", message = "pane runs codex" }
    end
  end
  res, fake = run_with({ picks = { "discuss", "open", "1", "1" }, inputs = { "t" }, panes = PANES, mutate = wrong })
  local c = fake.picks[5]
  check("repick: an attach error points at Pick other panes", c ~= nil and c.items[1].subtitle == "fix it with Pick other panes, or Cancel", c and c.items[1].subtitle)
end

do -- Open panes get the task: said right under Start, and picking that starts nothing
  local res, fake = run_with({ picks = { "discuss", "open", "1", "1", "notice" }, inputs = { "t" }, panes = PANES })
  local c = fake.picks[5]
  check("notice: under Start", c ~= nil and c.items[2].id == "notice" and c.items[2].title == "Use empty prompts. These panes will receive tasks." and c.items[2].subtitle == nil, c and c.items[2].title)
  check("notice: picking it asks again", #fake.picks == 6 and ids(fake.picks[6].items) == ids(c.items), #fake.picks)
  check("notice: picking it starts nothing", res.cancelled == true and started_nothing(fake))
  _, fake = run_with({ picks = { "discuss", "new", "claude" }, inputs = { "t" }, panes = PANES })
  c = fake.picks[#fake.picks]
  check("notice: not for new agents", c ~= nil and c.items[1].id == "start" and not ids(c.items):find("notice", 1, true), c and ids(c.items))
end

do -- scripted arguments that are refused say failed = true (a script can tell them from success)
  local cases = {
    { "attach", { preset = "discuss", attach = "maybe" }, "attach must be open or new" },
    { "confirm", { preset = "solo", coders = "codex", input = "x", confirm = "go" }, "confirm must be start" },
    { "coders on a saved workflow", { workflow = "mine", coders = "codex" }, "coders applies to templates only" },
    { "save on a saved workflow", { workflow = "mine", input = "x", confirm = "save" }, "already a saved workflow" },
    { "unknown workflow", { workflow = "nope" }, "no workflow nope" },
    { "unknown preset", { preset = "bogus" }, "unknown preset" },
  }
  for _, c in ipairs(cases) do
    local args = { cwd = REPO }
    for k, v in pairs(c[2]) do args[k] = v end
    local res, fake = run_with({ workflows = "mine.json\n" }, nil, CTX, args)
    check("refused " .. c[1] .. " → failed", res.failed == true and res.message ~= nil and res.message:find(c[3], 1, true) ~= nil, tostring(res.message))
    check("refused " .. c[1] .. " → nothing started", started_nothing(fake))
  end
end

do -- a malformed choices.json never breaks the source pick (and offers no "Last")
  local state = DIR .. "/state-last" -- rewritten below; the "last" case above is done with it
  local shapes = {
    "garbage{", "[]", "\"str\"",
    real_json.encode({ [REPO] = "x" }),
    real_json.encode({ [REPO] = { source = 5 } }),
    real_json.encode({ [REPO] = { source = "template:" } }),
    real_json.encode({ [REPO] = { source = "template:bogus" } }),
    real_json.encode({ [REPO] = { source = "workflow:" } }),
    real_json.encode({ [REPO] = { source = "template:solo", coders = "codex", roles = { 1, 2 }, params = { test_cmd = { "x" } }, layout = 3 } }),
  }
  for i, text in ipairs(shapes) do
    write_file(state .. "/choices.json", text)
    local ok, res, fake = pcall(run_with, { picks = {} }, { state_dir = state })
    check("bad choices #" .. i .. " → no crash", ok, tostring(res))
    if ok then
      local first = fake.picks[1] and fake.picks[1].items[1]
      local tolerated = first ~= nil and (first.id ~= "last" or (i == #shapes and first.title == "Last: Solo"))
      check("bad choices #" .. i .. " → picker shown", tolerated, first and first.id)
    end
  end
end

do -- More templates…, and a pool keeps its size when one provider runs everything
  local res, fake = run_with({ picks = { "more", "race", "codex", "start" }, inputs = { "t" } })
  check("more: second pick", ids(fake.picks[2].items) == "team,gated,race,lead", ids(fake.picks[2].items))
  check("more: race on codex", argv_str(res.args or {}) == "template:race --coders=codex,codex,codex --role=judge=codex", argv_str(res.args or {}))

  res, fake = run_with({ picks = { "panel", "new", "mix", "start" }, inputs = { "t" } })
  check("panel: template default keeps the mix", argv_str(res.args or {}) == "template:panel", argv_str(res.args or {}))
  check("panel: mix needs no re-preview", #cli_execs(fake, "preview") == 1)
  check("panel: no test command to edit", ids(fake.picks[4].items) == "start,role:panel_1,role:panel_2,role:panel_3,role:synthesize,edit,save,cancel" and (fake.picks[4].items[6] or {}).subtitle == "change the agents", ids(fake.picks[4].items))
end

do -- a scripted panel launch without `attach` asks nothing
  local res, fake = run_with({}, nil, CTX, { cwd = REPO, preset = "panel", coders = "claude,codex", input = "x", confirm = "start" })
  check("panel scripted: new agents, no prompts", #fake.picks == 0 and argv_str(res.args or {}) == "template:panel --coders=claude,codex", argv_str(res.args or {}))
end

do -- Ask open agents: any number of panes, no agent names or block ids typed, then who synthesizes
  local BINDS = "--bind=panel_1=block:p1 --bind=panel_2=block:p2 --bind=panel_3=block:p3"
  local res, fake = run_with({ picks = { "panel", "open", "1", "1", "1", "panel_2", "start" }, inputs = { "t" }, panes = PANES })
  check("ask: mode pick", ids(fake.picks[2].items) == "open,new", ids(fake.picks[2].items))
  check("ask: no way to stop before two agents", ids(fake.picks[4].items) == "1,2", ids(fake.picks[4].items))
  check("ask: done offered from the third pick on", ids(fake.picks[5].items) == "done,1" and fake.picks[5].items[1].title == "Ask these 2 agents", ids(fake.picks[5].items))
  check("ask: no pane left ends the picking; the synthesizer is asked", ids(fake.picks[6].items) == "panel_1,panel_2,panel_3,new" and fake.picks[6].items[2].title == "codex", ids(fake.picks[6].items))
  check("ask: panes give the agents", argv_str(res.args or {}) == "template:panel --coders=claude,codex,claude --attach --synthesizer=panel_2 " .. BINDS, argv_str(res.args or {}))
  check("ask: listed once, one preview, re-checked at Start", argv_str(fake.ran) == "panes preview panes", argv_str(fake.ran))

  res, fake = run_with({ picks = { "panel", "open", "2", "1", "done", "new", "start" }, inputs = { "t" }, panes = PANES })
  check("ask: two agents and a new synthesizer", argv_str(res.args or {}) == "template:panel --coders=codex,claude --attach --synthesizer=new --bind=panel_1=block:p2 --bind=panel_2=block:p1", argv_str(res.args or {}))

  for _, c in ipairs({ { "a pane pick", { "panel", "open", "1" } }, { "the synthesizer pick", { "panel", "open", "1", "1", "done" } } }) do
    res, fake = run_with({ picks = c[2], panes = PANES })
    check("ask: cancel at " .. c[1] .. " → nothing started", res.cancelled == true and started_nothing(fake) and #cli_execs(fake, "preview") == 0, tostring(res.message))
  end

  -- Scripted: block ids in slot order, or slot=block in any order; no prompt.
  for _, bind in ipairs({ "block:p1, block:p2,block:p3", "panel_3=block:p3,panel_1=block:p1,panel_2=block:p2" }) do
    res, fake = run_with({ panes = PANES }, nil, CTX, { cwd = REPO, preset = "panel", attach = "open", bind = bind, synthesizer = "panel_3", input = "x", confirm = "start" })
    check("ask scripted: no prompts", #fake.picks == 0 and #fake.inputs == 0)
    check("ask scripted: binds", argv_str(res.args or {}) == "template:panel --attach --synthesizer=panel_3 " .. BINDS, argv_str(res.args or {}))
  end
  res, fake = run_with({ panes = PANES }, nil, CTX, { cwd = REPO, preset = "panel", attach = "open", bind = "block:p1,block:p1", input = "x", confirm = "start" })
  check("ask scripted: one pane twice → refused", res.failed == true and res.message:find("both bound to pane block:p1", 1, true) ~= nil and started_nothing(fake), res.message)

  -- The last choice keeps the number of agents and the synthesizer, never the panes: they are asked again.
  local state = DIR .. "/state-last" -- the cases above are done with it
  write_file(state .. "/choices.json", real_json.encode({ [REPO] = { source = "template:panel", coders = { "claude", "codex" }, attach = true, synthesizer = "panel_2" } }))
  res, fake = run_with({ picks = { "last", "2", "1", "start" }, inputs = { "t" }, panes = PANES }, { state_dir = state })
  check("ask last: label", fake.picks[1].items[1].title == "Last: Panel (open agents; claude, codex)", fake.picks[1].items[1].title)
  write_file(state .. "/choices.json", real_json.encode({ [REPO] = { source = "template:discuss", max_rounds = 6 } }))
  local rounds = run_with({ picks = { "last", "start" }, inputs = { "t" }, panes = PANES }, { state_dir = state })
  check("last: the round limit is kept", argv_str(rounds.args or {}) == "template:discuss --max-rounds=6", argv_str(rounds.args or {}))
  write_file(state .. "/choices.json", real_json.encode({ [REPO] = { source = "template:discuss", models = { agent_b = "gpt-6", agent_a = "opus" }, efforts = { agent_a = "xhigh" }, profiles = { agent_b = "deep" } } }))
  local set = run_with({ picks = { "last", "start" }, inputs = { "t" }, panes = PANES }, { state_dir = state })
  check("last: the settings of single roles are kept", argv_str(set.args or {}) == "template:discuss --model=agent_a=opus --model=agent_b=gpt-6 --effort=agent_a=xhigh --profile=agent_b=deep", argv_str(set.args or {}))
  local other = run_with({ picks = { "last", "edit", "claude", "start" }, inputs = { "t" }, panes = PANES }, { state_dir = state })
  -- agy is not installed here, so claude does both roles already: with it on every role, nothing changes.
  check("last: the same agents keep them", argv_str(other.args or {}) == "template:discuss --coders=claude --model=agent_a=opus --model=agent_b=gpt-6 --effort=agent_a=xhigh --profile=agent_b=deep", argv_str(other.args or {}))
  other = run_with({ picks = { "last", "edit", "codex", "start" }, inputs = { "t" }, panes = PANES }, { state_dir = state })
  check("last: other agents do not get them", argv_str(other.args or {}) == "template:discuss --coders=codex", argv_str(other.args or {}))
  write_file(state .. "/choices.json", real_json.encode({ [REPO] = { source = "template:discuss", coders = { "claude", "codex" }, models = { agent_a = "opus", agent_b = "gpt-6" }, efforts = { agent_b = "high" } } }))
  other = run_with({ picks = { "last", "edit", "claude", "start" }, inputs = { "t" }, panes = PANES }, { state_dir = state })
  check("last: only the roles that change lose them", argv_str(other.args or {}) == "template:discuss --coders=claude --model=agent_a=opus", argv_str(other.args or {}))
  check("ask last: one pick per slot", argv_str(res.args or {}) == "template:panel --coders=claude,codex --attach --synthesizer=panel_2 --bind=panel_1=block:p2 --bind=panel_2=block:p1", argv_str(res.args or {}))
end

do -- outside a git repository: open agents only, and nothing can be saved there
  local out = { cwd = "/tmp/Projects" }
  local res, fake = run_with({ not_repo = true, picks = { "panel", "1", "1", "done", "panel_1", "start" }, inputs = { "t" }, panes = PANES }, nil, CTX, out)
  check("non-git: offered", ids(fake.picks[1].items) == "panel,discuss,sample", ids(fake.picks[1].items))
  check("non-git: no new synthesizer", ids(fake.picks[5].items) == "panel_1,panel_2", ids(fake.picks[5].items))
  check("non-git: confirmation says where, offers no save", ids(fake.picks[6].items) == "start,notice,where,role:panel_1,role:panel_2,repick,cancel" and fake.picks[6].items[3].title == "Runs in mac · ~/Projects · non-Git directory", ids(fake.picks[6].items))
  check("non-git: runs in the real folder", res.repo == "/real/Projects" and fake.windows[1].layout.block.options.cwd == "/real/Projects", res.repo)
  check("non-git: started", argv_str(res.args or {}) == "template:panel --coders=claude,codex --attach --synthesizer=panel_1 --bind=panel_1=block:p1 --bind=panel_2=block:p2", argv_str(res.args or {}))

  res, fake = run_with({ not_repo = true, picks = { "discuss", "1", "1", "start" }, inputs = { "t" }, panes = PANES }, nil, CTX, out)
  check("non-git: discuss uses open agents without asking", argv_str(res.args or {}) == "template:discuss --attach --bind=agent_a=block:p1 --bind=agent_b=block:p2", argv_str(res.args or {}))

  res, fake = run_with({ not_repo = true, panes = PANES }, nil, CTX, { cwd = "/tmp/Projects", preset = "panel", bind = "block:p1,block:p2", input = "x", confirm = "save", save_as = "p" })
  check("non-git: save refused", res.failed == true and res.message:find("needs a git repository", 1, true) ~= nil and started_nothing(fake), res.message)

  -- What needs a repository is refused by rex-wf's own preview, with its reason.
  local needs = function(p)
    p.ok = false
    p.diagnostics[#p.diagnostics + 1] = { level = "error", code = "not_a_repo", message = "solo needs one: worker starts an agent in a new worktree" }
  end
  res, fake = run_with({ not_repo = true, mutate = needs }, nil, CTX, { cwd = "/tmp/Projects", preset = "solo", coders = "codex", input = "x", confirm = "start" })
  check("non-git: solo refused with the reason", res.failed == true and res.message:find("new worktree", 1, true) ~= nil and started_nothing(fake), res.message)
end

for _, outside in ipairs({ false, true }) do
  local res, fake = run_with({ picks = { "sample" }, not_repo = outside })
  check("sample: new tab", res.opened and res.block_id == "block:new1" and #fake.windows == 1)
  local opts = fake.windows[1].layout.block.options
  check("sample: demo only", argv_str(opts.command) == BIN .. " demo" and opts.cwd == REPO)
  check("sample: no preview, launch or prompts", #fake.ran == 0 and #fake.inputs == 0 and #fake.picks == 1)
end

do -- optional Lua features: palette still loads and missing prompts never grant consent
  local fake = run_fake({})
  fake.rex.ui, fake.rex.bind, fake.rex.client = nil, nil, nil
  load_module(fake).setup({ bin = BIN, keys = "direct", state_dir = DIR .. "/state-run" })
  local res = fake.actions.workflow_run.run(CTX, { cwd = REPO })
  check("older Rex: unsupported picker", res.failed and res.reason == "unsupported" and started_nothing(fake))
  fake.rex.exec = nil
  res = fake.actions.workflow_run.run(CTX, { cwd = REPO })
  check("older Rex: missing exec", res.failed and res.message:find("rex.exec", 1, true) and started_nothing(fake))
end

do
  local fake = run_fake({})
  fake.pick_answers = { "sample" }
  local exec = fake.rex.exec
  fake.rex.exec = setmetatable({}, { __call = function(_, ...) return exec(...) end })
  fake.rex.layout = nil
  load_module(fake).setup({ bin = BIN, state_dir = DIR .. "/state-run" })
  local res = fake.actions.workflow_run.run(CTX, { cwd = REPO })
  check("sample: missing tabs suggests CLI", res.failed and res.message:find("rex-wf demo", 1, true) and started_nothing(fake))
end

do -- rex-wf errors are shown with their stderr
  local res, fake = run_with({ picks = { "solo" }, preview_error = "rex-wf: workflow \"x\" not found\n" })
  check("preview error → stderr shown", res.message ~= nil and res.message:find("not found", 1, true) ~= nil and res.message:find("preview", 1, true) ~= nil, res.message)
  check("preview error → nothing started", started_nothing(fake))

  fake = run_fake({})
  fake.pick_answers = { "discuss", "open" }
  local inner = fake.exec_handler
  fake.exec_handler = function(argv, opts)
    if argv[1] == BIN and argv[2] == "panes" then return { ok = false, code = 1, stdout = "", stderr = "no Rex server is running" } end
    return inner(argv, opts)
  end
  load_module(fake).setup({ bin = BIN, state_dir = DIR .. "/state-run", switch_wait = 0 })
  res = fake.actions.workflow_run.run(CTX, { cwd = REPO })
  check("panes error → stderr shown", res.message ~= nil and res.message:find("no Rex server is running", 1, true) ~= nil, res.message)
  check("panes error → nothing started", started_nothing(fake))
end

do -- a preview that is not ready: errors listed, no Start; scripted start refused
  local broken = function(p)
    p.ok = false
    p.diagnostics[#p.diagnostics + 1] = { level = "error", code = "provider_not_installed", message = "claude is not installed; used by worker" }
  end
  local res, fake = run_with({ picks = { "solo", "claude" }, inputs = { "t" }, mutate = broken })
  local confirm = fake.picks[3]
  check("not ready: no Start", confirm ~= nil and ids(confirm.items) == "diag1,role:worker,edit,save,cancel", confirm and ids(confirm.items))
  check("not ready: error row", confirm.items[1].title == "Error: claude is not installed; used by worker", confirm.items[1].title)
  check("not ready: cancelled", res.cancelled == true and started_nothing(fake))

  res, fake = run_with({ mutate = broken }, nil, CTX, { cwd = REPO, preset = "solo", coders = "claude", input = "x", confirm = "start" })
  check("not ready scripted: failed with the error", res.failed == true and res.message:find("not installed", 1, true) ~= nil, res.message)
  check("not ready scripted: nothing started", started_nothing(fake))
end

do -- Edit settings: provider and test command, then one re-preview and the confirmation again
  local res, fake = run_with({ picks = { "solo", "claude", "edit", "codex", "start" }, inputs = { "t", "pnpm test" } })
  check("edit: test prompt prefilled empty (skipped)", fake.inputs[2] ~= nil and fake.inputs[2].value == "", fake.inputs[2] and fake.inputs[2].value)
  local pv = cli_execs(fake, "preview")
  check("edit: re-previewed", #pv == 3 and argv_str(pv[3].argv) == BIN .. " preview template:solo --coders=codex --param=test_cmd=pnpm test --json", pv[3] and argv_str(pv[3].argv))
  check("edit: confirmation shows the new summary", fake.picks[5].title == "solo · codex · planned", fake.picks[5].title)
  check("edit: started with the edits", argv_str(res.args or {}) == "template:solo --coders=codex --param=test_cmd=pnpm test", argv_str(res.args or {}))

  res, fake = run_with({ picks = { "solo", "claude", "edit", "claude", "cancel" }, inputs = { "t", "" } })
  check("edit: unchanged → no re-preview", #cli_execs(fake, "preview") == 2, #cli_execs(fake, "preview"))
end

do -- Start pins the run to the last preview the user confirmed (here: the one after Edit settings)
  local res, fake = run_with({ picks = { "solo", "claude", "edit", "codex", "start" }, inputs = { "t", "pnpm test" } })
  local cmd = #fake.windows == 1 and fake.windows[1].layout.block.options.command or {}
  check("plan: expect-plan of the edited preview", res.run_id ~= nil and contains(cmd, "--expect-plan=plan:template:solo:--coders=codex --param=test_cmd=pnpm test"), argv_str(cmd))
  local n = 0
  for _, a in ipairs(cmd) do if a:find("^%-%-expect%-plan=") then n = n + 1 end end
  check("plan: exactly one --expect-plan", n == 1, n)
end

do -- the confirmation shows each role's agent and, for open agents, the pane picked for it
  local codex2 = {
    { block_id = "block:c1", session_id = "session:a", session_label = "work", label = "codex 1", foreground = "codex", provider = "codex", state = "idle" },
    { block_id = "block:c2", session_id = "session:b", session_label = "review", label = "codex 2", foreground = "codex", provider = "codex", state = "idle" },
  }
  local res, fake = run_with({ picks = { "discuss", "open", "1", "1", "role:agent_a", "cancel" }, inputs = { "t" }, panes = codex2 })
  local c = fake.picks[5]
  check("roles: one row per role", c ~= nil and ids(c.items) == "start,notice,role:agent_a,role:agent_b,repick,save,cancel", c and ids(c.items))
  local ra, rb = c and c.items[3] or {}, c and c.items[4] or {}
  check("roles: agent_a row", ra.title == 'agent_a → Codex · pane "codex 1"' and ra.subtitle == "session work", tostring(ra.title) .. " | " .. tostring(ra.subtitle))
  check("roles: agent_b row", rb.title == 'agent_b → Codex · pane "codex 2"' and rb.subtitle == "session review", tostring(rb.title))
  check("roles: picking a role row shows the confirmation again", #fake.picks == 6 and fake.picks[6].title == c.title and res.cancelled == true, #fake.picks)

  -- Scripted binds (no picker): the row names the block id.
  res, fake = run_with({ panes = codex2, picks = { "cancel" } }, nil, CTX, { cwd = REPO, preset = "discuss", attach = "open", bind_a = "block:c1", bind_b = "block:c2", input = "x" })
  local s = fake.picks[1]
  check("roles: scripted bind names the block", s ~= nil and s.items[3] ~= nil and s.items[3].title == 'agent_a → Codex · pane "block:c1"', s and s.items[3] and s.items[3].title)

  -- Save as workflow keeps the agents inferred from the picked panes (never the panes themselves).
  res, fake = run_with({ picks = { "discuss", "open", "1", "1", "save" }, inputs = { "t", "talk" }, panes = codex2 })
  local new = cli_execs(fake, "new")
  local file = REPO .. "/.rex-wf/workflows/talk.json"
  check("save inferred: saves codex/codex", new[1] ~= nil and argv_str(new[1].argv) == BIN .. " new discuss --role=agent_a=codex --role=agent_b=codex --attach --out " .. file, new[1] and argv_str(new[1].argv))
  check("save inferred: no block ids saved", new[1] ~= nil and argv_str(new[1].argv):find("block:", 1, true) == nil)
  check("save inferred: saved", res.saved == file, res.message)

  -- An explicit role is kept as chosen; only the unset slots are filled from the preview.
  local L = { kind = "template", name = "discuss", spec = "template:discuss", attach = true, roles = { agent_a = "claude" }, params = {}, bindings = { agent_a = "block:c1", agent_b = "block:c2" } }
  local mfake = new_fake()
  local m = load_module(mfake)
  m.setup({ bin = BIN })
  local saved = (m._internal.save_flags or function() return {} end)(L, { roles = {
    { node = "agent_a", provider = "codex", placement = "attach", slot = "agent_a" },
    { node = "agent_b", provider = "agy", placement = "attach", slot = "agent_b" },
  } })
  check("save inferred: explicit role wins", argv_str(saved) == "--role=agent_a=claude --role=agent_b=agy --attach", argv_str(saved))
end

do -- the script files that steps run are listed before Start is picked, in a fixed order
  local with = function(p)
    p.script_digests = {
      zed = { { path = "scripts/z.sh", status = "missing" } },
      bench = { { path = "scripts/a.py", status = "file", sha256 = string.rep("ab", 32) }, { path = "gen.sh", status = "later" } },
    }
  end
  local _, fake = run_with({ workflows = "mine.json\n", picks = { "wf1" }, inputs = { "t" }, mutate = with })
  local c = fake.picks[2]
  local rows = {}
  for _, it in ipairs(c and c.items or {}) do
    if it.id:match("^script:") then rows[#rows + 1] = it.title .. " | " .. tostring(it.subtitle) end
  end
  check("scripts: listed", table.concat(rows, "\n") == "script bench: scripts/a.py | sha256 abababababab\nscript bench: gen.sh | not there yet: the run creates it\nscript zed: scripts/z.sh | does not exist", table.concat(rows, "\n"))
end

do -- what the run will tell the outside is listed before Start is picked, without a value of env or headers
  local with = function(p)
    p.hooks = {
      { id = "chat", label = "Team chat", enabled = true, events = { "gate", "finish" }, type = "webhook", target = "https://x.test/h", given = { "Authorization", "X-Team" }, timeout_sec = 15, max_retries = 2 },
      { id = "ping", enabled = true, events = { "hold" }, type = "command", target = "sh -c 'curl x\n| sh'", given = { "TOKEN" }, timeout_sec = 30, max_retries = 0 },
      { id = "off", enabled = false, events = { "finish" }, type = "command", target = "./x.sh", given = {}, timeout_sec = 30, max_retries = 1 },
    }
    p.workflow_json = { notifications = { { target = { headers = { Authorization = "Bearer s3cret" } } } } }
  end
  local _, fake = run_with({ workflows = "mine.json\n", picks = { "wf1" }, inputs = { "t" }, mutate = with })
  local c = fake.picks[2]
  local rows, all = {}, {}
  for _, it in ipairs(c and c.items or {}) do
    local row = it.title .. " | " .. tostring(it.subtitle)
    all[#all + 1] = row
    if it.id:match("^hook:") then rows[#rows + 1] = row end
  end
  local got = table.concat(rows, "\n")
  check("hooks: listed", got == "hook chat: sends to https://x.test/h | Team chat · on gate, finish · headers Authorization, X-Team · up to 2 retries\nhook ping: runs sh -c 'curl x | sh' | on hold · env TOKEN\nhook off: off (runs ./x.sh) | on finish · up to 1 retry", got)
  check("hooks: no value shown", #all > 0 and table.concat(all, "\n"):find("s3cret", 1, true) == nil)
end

do -- "test command" is offered only when the test step is exactly one {{params.X}} reference
  -- `make {{params.suite}}`: editing suite would not set the whole command, so it is not offered.
  local res, fake = run_with({ picks = { "solo", "claude", "edit", "codex", "start" }, inputs = { "t" }, test_raw = "make {{params.suite}}", declared = { suite = "unit" } })
  local c = fake.picks[3]
  check("test param: partial reference → agents only", c ~= nil and c.items[3].id == "edit" and c.items[3].subtitle == "change the agents", c and c.items[3] and c.items[3].subtitle)
  check("test param: partial reference → no test prompt", #fake.inputs == 1, #fake.inputs)
  check("test param: partial reference → started without a param", argv_str(res.args or {}) == "template:solo --coders=codex", argv_str(res.args or {}))

  res, fake = run_with({ picks = { "solo", "cancel" }, inputs = { "t" }, test_raw = "make {{params.suite}}", declared = { suite = "unit" },
    detected = { { provider = "codex", installed = true, path = "/bin/codex" } } })
  check("test param: nothing to edit → no Edit settings", fake.picks[2] ~= nil and ids(fake.picks[2].items) == "start,role:worker,save,cancel", fake.picks[2] and ids(fake.picks[2].items))

  -- `{{ params.suite }}` (the whole command): its param is what the prompt edits.
  res, fake = run_with({ picks = { "solo", "claude", "edit", "codex", "start" }, inputs = { "t", "npm test" }, test_raw = "  {{ params.suite }} ", declared = { suite = "true" } })
  check("test param: whole-command reference → prompt", fake.inputs[2] ~= nil and fake.inputs[2].value == "", fake.inputs[2] and fake.inputs[2].value)
  check("test param: edits that param", argv_str(res.args or {}) == "template:solo --coders=codex --param=suite=npm test", argv_str(res.args or {}))
end

do -- Re-review: the editable test param comes from the preview's tests.editable, not tests.node
  -- `{{params.test_cmd}}` (default true) then a fixed `make lint`: the aggregate names lint, yet
  -- the test command stays editable.
  local mixed = function(p)
    p.workflow_json.nodes[#p.workflow_json.nodes + 1] = { id = "lint", type = "shell", role = "test", cmd = "make lint" }
    p.tests = { node = "lint", cmd = "make lint", status = "planned", reason = "runs before landing",
      editable = { { node = "test", param = "test_cmd", declared = "true" } } }
  end
  local res, fake = run_with({ picks = { "solo", "claude", "edit", "codex", "start" }, inputs = { "t", "pnpm test" }, mutate = mixed })
  check("editable: mixed steps → test prompt", fake.inputs[2] ~= nil and fake.inputs[2].title == "Test command (empty: skip tests)", fake.inputs[2] and fake.inputs[2].title)
  check("editable: mixed steps → edits test_cmd", argv_str(res.args or {}) == "template:solo --coders=codex --param=test_cmd=pnpm test", argv_str(res.args or {}))

  -- An empty list is the preview's answer (nothing editable), even when tests.node is a param step.
  res, fake = run_with({ picks = { "solo", "claude", "edit", "codex", "start" }, inputs = { "t" },
    mutate = function(p) p.tests.editable = {} end })
  check("editable: empty list → no test prompt", #fake.inputs == 1, #fake.inputs)
end

do -- Re-review: a worktree agent reusing another node's session shares that node's worktree
  local reuse = function(p)
    p.roles[#p.roles + 1] = { node = "fixer", provider = "claude", agent = "claude", placement = "worktree", session = "reuse:worker" }
    p.roles[#p.roles + 1] = { node = "notes", provider = "claude", agent = "claude", placement = "scratch", session = "reuse:worker" }
    p.roles[#p.roles + 1] = { node = "alt", provider = "claude", agent = "claude", placement = "worktree", session = "fork:worker" }
  end
  local _, fake = run_with({ picks = { "solo", "claude", "cancel" }, inputs = { "t" }, mutate = reuse })
  local rows = {}
  for _, it in ipairs((fake.picks[3] or {}).items or {}) do rows[it.id] = it end
  check("reuse row: shares the worktree", rows["role:fixer"] ~= nil and rows["role:fixer"].title == "fixer → Claude · shares worker's worktree", rows["role:fixer"] and rows["role:fixer"].title)
  check("reuse row: names the session it continues", rows["role:fixer"] ~= nil and rows["role:fixer"].subtitle == "continues worker's session in its pane", rows["role:fixer"] and rows["role:fixer"].subtitle)
  check("reuse row: other placement shares the checkout", rows["role:notes"] ~= nil and rows["role:notes"].title == "notes → Claude · scratch · shares worker's checkout", rows["role:notes"] and rows["role:notes"].title)
  check("reuse row: a fork keeps its own worktree", rows["role:alt"] ~= nil and rows["role:alt"].title == "alt → Claude · new worktree · session fork:worker", rows["role:alt"] and rows["role:alt"].title)
  check("reuse row: plain worker unchanged", rows["role:worker"] ~= nil and rows["role:worker"].title == "worker → Claude · new worktree", rows["role:worker"] and rows["role:worker"].title)
end

do -- Re-review: the configured node runs rex-wf even when an earlier recorded folder has a node
  -- bin/rex-wf runs the bare `node` on PATH: with path /a:/b (both hold recorded tools) that was
  -- /a/node, never the configured /b/node. A checkout's entry point now runs on /b/node itself.
  local ck = DIR .. "/node-ck" -- its bin/ and src/cli/ folders are made by the runner (no mkdir here)
  write_file(ck .. "/bin/rex-wf", "#!/bin/sh\n")
  write_file(ck .. "/src/cli/index.ts", "\n")
  local ckbin, entry = ck .. "/bin/rex-wf", ck .. "/src/cli/index.ts"
  local prefix = { "/b/node", "--no-warnings=ExperimentalWarning", entry }
  local cfg = { bin = ckbin, node = "/b/node", path = "/a:/b" }

  local fake = new_fake()
  fake.current_session = "session:mine"
  fixture_sessions(fake)
  load_module(fake).setup(cfg)
  fake.actions.workflow_open.run(CTX, { cwd = "/repo" })
  local o = fake.windows[1] and fake.windows[1].layout.block.options or {}
  check("node: home runs on the configured node", argv_str(o.command or {}) == argv_str(prefix), argv_str(o.command or {}))
  check("node: agent tools keep their PATH order", o.env ~= nil and o.env.PATH:sub(1, #"/a:/b:") == "/a:/b:", o.env and o.env.PATH)
  fake.actions.workflow_canvas.run(CTX, { cwd = "/repo" })
  local c = fake.windows[2] and fake.windows[2].layout.block.options.command or {}
  check("node: canvas runs on the configured node", argv_str(c) == argv_str(prefix) .. " canvas", argv_str(c))

  local state = DIR .. "/state-node"
  set_runs_index(state, { r1 = { run_id = "r1", status = "active" } })
  fake = new_fake()
  fixture_sessions(fake)
  fake.exec_handler = function() return { ok = true, code = 0, stdout = status_json({}), stderr = "" } end
  load_module(fake).setup({ bin = ckbin, node = "/b/node", path = "/a:/b", state_dir = state })
  fake.actions.workflow_gates.run(CTX, {})
  check("node: exec runs on the configured node", fake.execs[1] ~= nil and argv_str(fake.execs[1].argv) == argv_str(prefix) .. " status --all --json", fake.execs[1] and argv_str(fake.execs[1].argv))

  local res
  res, fake = run_with({ cli_prefix = prefix }, cfg, CTX, { cwd = REPO, preset = "solo", coders = "codex", input = "x", confirm = "start" })
  local cmd = fake.windows[1] and fake.windows[1].layout.block.options.command or {}
  check("node: run launcher runs the configured node", cmd[3] == LAUNCHER and cmd[4] == "/b/node" and cmd[5] == prefix[2] and cmd[6] == entry and cmd[7] == "run", argv_str(cmd))
  check("node: run started", res.run_id ~= nil, res.message)

  -- Without node, or when bin is not a checkout's bin/rex-wf, bin runs as before.
  fake = new_fake()
  fake.current_session = "session:mine"
  fixture_sessions(fake)
  load_module(fake).setup({ bin = ckbin, path = "/a:/b" })
  fake.actions.workflow_open.run(CTX, { cwd = "/repo" })
  check("node: unset → bin", argv_str(fake.windows[1].layout.block.options.command) == ckbin, argv_str(fake.windows[1].layout.block.options.command))
  fake = new_fake()
  fake.current_session = "session:mine"
  fixture_sessions(fake)
  load_module(fake).setup({ bin = BIN, node = "/b/node" })
  fake.actions.workflow_open.run(CTX, { cwd = "/repo" })
  check("node: no entry point next to bin → bin", argv_str(fake.windows[1].layout.block.options.command) == BIN, argv_str(fake.windows[1].layout.block.options.command))
  -- A bin that is not a checkout's (a symlink, a shim) still runs on the configured node: bin/rex-wf
  -- honours REX_WF_NODE_BIN, and so does every rex-wf that Home or the editor starts from the pane.
  local nenv = fake.windows[1].layout.block.options.env or {}
  check("node: pane env pins REX_WF_NODE_BIN", nenv.REX_WF_NODE_BIN == "/b/node", nenv.REX_WF_NODE_BIN)
  fake = new_fake()
  fixture_sessions(fake)
  fake.exec_handler = function() return { ok = true, code = 0, stdout = status_json({}), stderr = "" } end
  load_module(fake).setup({ bin = BIN, node = "/b/node", state_dir = state })
  fake.actions.workflow_gates.run(CTX, {})
  local xenv = fake.execs[1] and fake.execs[1].opts.env or {}
  check("node: exec env pins REX_WF_NODE_BIN", xenv.REX_WF_NODE_BIN == "/b/node", xenv.REX_WF_NODE_BIN)
  fake = new_fake()
  fake.current_session = "session:mine"
  fixture_sessions(fake)
  load_module(fake).setup({ bin = ckbin, path = "/a:/b" })
  fake.actions.workflow_open.run(CTX, { cwd = "/repo" })
  local uenv = fake.windows[1].layout.block.options.env or {}
  check("node: unset → no REX_WF_NODE_BIN", uenv.REX_WF_NODE_BIN == nil, uenv.REX_WF_NODE_BIN)
end

do -- task prompt with no app connected: failed, nothing started
  local res, fake = run_with({ picks = { "solo", "claude" }, input_reason = "no_client" })
  check("run: no_client task input → failed", res.failed == true and res.cancelled == false and res.reason == "no_client", tostring(res.reason))
  check("run: no_client task input → nothing started", started_nothing(fake))
end

do -- scripted workflow / preset names that do not exist
  local res, fake = run_with({ workflows = "mine.json\n" }, nil, CTX, { cwd = REPO, workflow = "nope" })
  check("run: unknown workflow arg", res.message ~= nil and res.message:find("no workflow nope", 1, true) ~= nil and #fake.ran == 0, res.message)
  res, fake = run_with({}, nil, CTX, { cwd = REPO, preset = "bogus" })
  check("run: unknown preset arg", res.message ~= nil and res.message:find("unknown preset", 1, true) ~= nil and #fake.ran == 0, res.message)
end

do -- pure helpers
  local fake = new_fake()
  local m = load_module(fake)
  m.setup({ bin = BIN })
  local I = m._internal
  check("launch_args order", argv_str(I.launch_args({ kind = "template", name = "team", spec = "template:team", coders = { "a", "b" }, roles = { reviewer = "x", planner = "y" }, gates = { "plan" }, plan = true, attach = true, params = { z = "1", a = "2" }, bindings = { s2 = "b2", s1 = "b1" }, layout = "tabs" }))
    == "template:team --coders=a,b --role=planner=y --role=reviewer=x --gates=plan --plan --attach --param=a=2 --param=z=1 --bind=s1=b1 --bind=s2=b2 --layout=tabs")
  local function set(name, was, now, installed)
    local before = { name = name, coders = was.coders, roles = was.roles, models = was.models }
    local L = { kind = "template", name = name, spec = "template:" .. name, coders = now.coders, roles = now.roles, params = {}, bindings = {} }
    I.keep_role_settings(L, before, installed)
    return argv_str(I.launch_args(L))
  end
  local all = { "claude", "codex", "agy" }
  check("settings: a pool keeps those whose member stays",
    set("team", { coders = { "claude", "codex" }, models = { coder_1 = "a", coder_2 = "b", reviewer = "c" } }, { coders = { "claude", "agy" } }, all) == "template:team --coders=claude,agy --model=coder_1=a --model=reviewer=c")
  check("settings: a member that is gone loses them",
    set("team", { coders = { "claude", "codex" }, models = { coder_2 = "b" } }, { coders = { "claude" } }, all) == "template:team --coders=claude")
  check("settings: a role of its own is told from the pool",
    set("team", { coders = { "claude" }, roles = { reviewer = "codex" }, models = { coder_1 = "a", reviewer = "c" } }, { coders = { "claude" }, roles = { reviewer = "claude" } }, all) == "template:team --coders=claude --role=reviewer=claude --model=coder_1=a")
  check("settings: against the agent that a template has by itself",
    set("pair", { models = { coder = "a", reviewer = "b" } }, { coders = { "claude" } }, all) == "template:pair --coders=claude --model=coder=a")
  check("launch_args: files take no template flags", argv_str(I.launch_args({ kind = "file", name = "w", spec = "workflow:w", coders = { "a" }, params = {}, bindings = {} })) == "workflow:w")
  check("launcher_argv", argv_str(I.launcher_argv("/b", { "run", "x" })) == "/bin/sh -c " .. LAUNCHER .. " /b run x")
  check("launch_label discuss", I.launch_label({ kind = "template", name = "discuss", attach = true }) == "Discuss (open agents)")
  check("launch_label dedupes coders", I.launch_label({ kind = "template", name = "panel", coders = { "codex", "codex" } }) == "Panel (codex)")
  -- Same cases as isNoopTestCmd (test/unit/testStatus.test.ts).
  local noop = I.noop_test_cmd or function() return nil end
  for _, c in ipairs({ "", "  ", "(none)", "true", "true;", ":", ":;", "exit 0", "exit 0;", "# TODO", "  # TODO  ",
    "# a\n\n# b", "true # nothing yet", "true\n# later: npm test",
    -- Re-review: `;` also starts a new shell word (a comment may follow it directly), and a
    -- `;`-separated run of no-ops is still a no-op.
    "true;# TODO", "true ; # TODO", "true; :", ": ; true # x", "exit 0 ; true;",
    -- CRLF text: a comment holding the `\r` is still a comment.
    "# TODO\r\n", "true # unit\r\n", "true\r\n# placeholder\r\n", "true;# TODO\r\n" }) do
    check("noop_test_cmd: " .. string.format("%q", c) .. " is a no-op", noop(c) == true)
  end
  for _, c in ipairs({ "pnpm test", "true && npm test", "true; npm test", "# x\nnpm test", "npm test # unit",
    "true \\\nnpm test", "true#x", "exit 1", "echo \"#\"",
    ";", "true;;", "; true", "true;#x\nnpm test", "true; npm test # x", "echo a;#b",
    "true\r\nnpm test\r\n", "npm test # unit\r\n" }) do
    check("noop_test_cmd: " .. string.format("%q", c) .. " runs something", noop(c) == false)
  end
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
