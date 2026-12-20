-- rex_workflow: plain-Lua Rex integration for rex-wf (M4, M5a).
--
-- Load it from your Rex init.lua with two lines (`rex-wf init-lua` shows and, with your consent,
-- adds them):
--   package.path = "/path/to/rex-workflow/rex/lua/?.lua;/path/to/rex-workflow/rex/lua/?/init.lua;" .. package.path
--   require("rex_workflow").setup({ bin = "/path/to/rex-workflow/bin/rex-wf", node = "/path/to/node" })
--
-- Palette actions (category "Workflow"):
--   workflow_open           open the rex-wf home screen here (runs, gates, workflows), or focus it
--   workflow_canvas         open the rex-wf canvas here, or focus it if it is already open
--   workflow_run            pick a workflow of this pane's repo, type the task, start the run
--   workflow_gates          jump to the canvas of a pending gate (never decides it)
--   workflow_focus_blocked  focus the next pane that needs you (blocked agent, quiet agent, gate)
--
-- Rex facts this module relies on (docs/M0_SPIKE_RESULTS.md and the Rex Lua reference):
--   * Rex runs Lua 5.1. Action names hold only lowercase letters, digits and underscores.
--   * io.popen / os.execute do not exist; rex.exec(argv, opts) runs a command and captures stdout.
--   * rex.sleep / rex.after / rex.wait do not exist in the config file.
--   * rex.ui.pick / rex.ui.input work only inside an action's run.
--   * rex.client.queue(name, args) runs a client action (session.select) after run returns.
--   * There is no notification API, so messages are shown as a one-item palette pick.
--   * A prompt called through pcall returns nil, "failed" without asking anyone, so prompts are
--     always called directly; rex.client.queue and rex.call may raise and stay wrapped in pcall.
local M = {}

M.VERSION = "0.5.0"

local SHELL_FLAVOR = "com.superlogical.terminal.shell"

-- Keys used by `keys = "leader"` (after the leader) and `keys = "direct"`.
local LEADER_KEYS = {
  workflow_open = "o",
  workflow_canvas = "c",
  workflow_run = "r",
  workflow_gates = "g",
  workflow_focus_blocked = "b",
}
local DIRECT_KEYS = {
  workflow_open = "ctrl+alt+shift+o",
  workflow_canvas = "ctrl+alt+shift+w",
  workflow_run = "ctrl+alt+shift+r",
  workflow_gates = "ctrl+alt+shift+g",
  workflow_focus_blocked = "ctrl+alt+shift+b",
}

local defaults = {
  bin = nil,              -- absolute path to bin/rex-wf (required)
  node = nil,             -- absolute path to node; its folder is put first on PATH for rex-wf
  state_dir = nil,        -- rex-wf state dir (default: $REX_WF_STATE_DIR or ~/.local/state/rex-wf)
  -- Rex server address (e.g. unix:///tmp/iso/rex.sock). When set, rex-wf and its panes get it as
  -- REX_SERVER and REX_WF_REX_SERVER, so they talk to this server rather than autostarting the default.
  server = nil,
  canvas_label = "rex-wf canvas",
  home_label = "rex-wf home",
  category = "Workflow",
  -- false: palette only (default).
  -- "leader": <leader>>o home, >c canvas, >r run, >g gates, >b focus blocked.
  -- "direct": ctrl+alt+shift+o (home) / w (canvas) / r / g / b.
  -- a table: action name -> key, e.g. { workflow_canvas = "ctrl+alt+shift+w" }.
  keys = false,
  leader = "ctrl+alt+shift+w",
  exec_timeout = 20,      -- seconds for `rex-wf status --json`
  switch_wait = 12,       -- seconds workflow_run waits for the new run's Rex session
}

M.config = nil
-- The last target workflow_focus_blocked focused, so pressing it again moves to the next one.
M.last_focus = nil

local function merge(base, over)
  local out = {}
  for k, v in pairs(base) do out[k] = v end
  for k, v in pairs(over or {}) do out[k] = v end
  return out
end

local function trim(s)
  return (tostring(s or ""):gsub("^%s+", ""):gsub("%s+$", ""))
end

local function fail(msg)
  error("rex_workflow: " .. msg, 0)
end

local function cfg_or_fail()
  local cfg = M.config
  if cfg == nil or type(cfg.bin) ~= "string" or cfg.bin == "" then
    fail("call setup({ bin = \"/abs/path/to/rex-wf\" }) first")
  end
  return cfg
end

local function dirname(p)
  return (p:gsub("/+$", ""):match("^(.*)/[^/]*$")) or "."
end

-- Rex has no toast API: show the message as the title of a one-item palette pick. Called directly
-- (never through pcall, where Rex refuses prompts). The result says whether anyone saw it, so a
-- scripted `rex do` (no app connected: reason "no_client") still gets the message.
local function inform(msg)
  local id, reason = rex.ui.pick({ title = msg, items = { { id = "ok", title = "OK" } } })
  return {
    message = msg,
    shown = id ~= nil or reason == "cancelled" or reason == "timeout",
    reason = reason,
  }
end

-- A choice prompt that returned nothing. Only the user's cancel (or a timeout) is "cancelled"; any
-- other reason (no_client, busy, failed, unsupported) means nobody was asked, which a script reading
-- `rex do` output must not mistake for the user declining.
local function prompt_result(reason)
  if reason == nil or reason == "cancelled" or reason == "timeout" then
    return { cancelled = true, reason = reason }
  end
  return { cancelled = false, failed = true, reason = reason }
end

-- Environment for panes the module opens. The Rex server may have been started by launchd with a
-- bare PATH, so put node's folder first when `node` is configured (bin/rex-wf runs `node`).
local function pane_env()
  local cfg = M.config
  local env = {}
  local any = false
  if type(cfg.node) == "string" and cfg.node ~= "" then
    env.PATH = dirname(cfg.node) .. ":" .. (os.getenv("PATH") or "/usr/bin:/bin:/usr/sbin:/sbin")
    any = true
  end
  if type(cfg.state_dir) == "string" and cfg.state_dir ~= "" then
    env.REX_WF_STATE_DIR = cfg.state_dir
    any = true
  end
  if type(cfg.server) == "string" and cfg.server ~= "" then
    env.REX_SERVER = cfg.server
    env.REX_WF_REX_SERVER = cfg.server
    any = true
  end
  if any then return env end
  return nil
end

-- Environment for rex.exec: as for panes, and never inherit a node's run/ticket variables.
local function exec_env()
  local env = pane_env() or {}
  env.REX_WF_RUN = false
  env.REX_WF_NODE = false
  env.REX_WF_TICKET = false
  return env
end

local function state_dir()
  local cfg = M.config
  if type(cfg.state_dir) == "string" and cfg.state_dir ~= "" then return cfg.state_dir end
  local env = os.getenv("REX_WF_STATE_DIR")
  if env ~= nil and env ~= "" then return env end
  return (os.getenv("HOME") or "") .. "/.local/state/rex-wf"
end

local function read_file(path)
  local f = io.open(path, "r")
  if f == nil then return nil end
  local s = f:read("*a")
  f:close()
  return s
end

local function decode_json(text)
  local ok, v = pcall(rex.json.decode, text)
  if ok then return v end
  return nil
end

-- runs.json entries ({ run_id = { status, repo, rex_session, ... } }), or {} when there is none.
local function runs_index()
  local text = read_file(state_dir() .. "/runs.json")
  if text == nil then return {} end
  local doc = decode_json(text)
  if type(doc) ~= "table" or type(doc.runs) ~= "table" then return {} end
  return doc.runs
end

local function has_active_run()
  for _, e in pairs(runs_index()) do
    if type(e) == "table" and e.status == "active" then return true end
  end
  return false
end

-- Run `rex-wf <args...>` and return its stdout, or nil and an error message.
local function run_cli(args, timeout)
  local cfg = M.config
  local argv = { cfg.bin }
  for i = 1, #args do argv[#argv + 1] = args[i] end
  local r, err = rex.exec(argv, { env = exec_env(), timeout = timeout or cfg.exec_timeout })
  if r == nil then return nil, "could not run " .. cfg.bin .. ": " .. tostring(err) end
  if not r.ok then
    local why = r.timed_out and "timed out" or trim(r.stderr ~= "" and r.stderr or r.stdout)
    return nil, "rex-wf " .. table.concat(args, " ") .. " failed: " .. why
  end
  return r.stdout
end

-- Snapshots of every run the daemon hosts (`rex-wf status --all --json`). Reads runs.json first so
-- that, when no run is active, nothing is executed and no daemon is started.
local function load_runs()
  if not has_active_run() then return {} end
  local out, err = run_cli({ "status", "--all", "--json" })
  if out == nil then fail(err) end
  local runs = decode_json(out)
  if type(runs) ~= "table" then fail("rex-wf status --json printed something that is not JSON") end
  return runs
end

-- Which session holds block_id? Tries `hint` first, then every session on the server.
local function locate_block(block_id, hint)
  local tried = {}
  local function look(session_id)
    if session_id == nil or tried[session_id] then return nil end
    tried[session_id] = true
    local res = rex.session.list_blocks({ session_id = session_id })
    if res == nil then return nil end
    for _, b in ipairs(res.blocks or {}) do
      if b.block_id == block_id then return b end
    end
    return nil
  end
  local b = look(hint)
  if b ~= nil then return hint, b end
  local res = rex.call("session.list", {})
  for _, s in ipairs((res and res.sessions) or {}) do
    b = look(s.session_id)
    if b ~= nil then return s.session_id, b end
  end
  return nil
end

-- Focus a block in any session; switch the invoking app to that session when it is another one.
-- Never sends input to the block.
local function focus_anywhere(ctx, block_id, hint_session)
  local session_id, b = locate_block(block_id, hint_session)
  if session_id == nil then return false, "pane " .. tostring(block_id) .. " no longer exists" end
  if b.placement ~= nil and b.placement ~= "placed" then
    return false, "pane " .. tostring(block_id) .. " is not in a window (" .. tostring(b.placement) .. ")"
  end
  local _, err = rex.session.focus_block({ session_id = session_id, block_id = block_id })
  if err ~= nil then return false, "focusing the pane failed: " .. tostring(err) end
  if session_id ~= ctx.session_id then
    local args = { session_id = session_id }
    if b.window_id ~= nil then args.window_id = b.window_id end
    local ok, qerr = pcall(rex.client.queue, "session.select", args)
    if not ok then return false, "the pane is in another session and switching to it failed: " .. tostring(qerr) end
  end
  return true
end

-- Returns the placed block of the invoking session with this label, or nil.
local function find_placed(label)
  local res, err = rex.session.list_blocks({})
  if res == nil then return nil, err end
  for _, b in ipairs(res.blocks or {}) do
    if b.label == label and b.placement == "placed" then return b end
  end
  return nil
end

local function shell_layout(label, argv, cwd, keep_open)
  local options = { command = argv }
  if type(cwd) == "string" and cwd ~= "" then options.cwd = cwd end
  local env = pane_env()
  if env ~= nil then options.env = env end
  if keep_open then options.exit = { on_completion = false } end
  return rex.layout.block({ flavor = SHELL_FLAVOR, label = label, options = options })
end

-- workflow_canvas: open `rex-wf canvas` in this session, or focus the open one.
local function open_canvas(ctx, args)
  local cfg = cfg_or_fail()
  args = args or {}

  local existing, ferr = find_placed(cfg.canvas_label)
  if ferr ~= nil then fail("listing blocks failed: " .. tostring(ferr)) end
  if existing ~= nil then
    local _, err = rex.session.focus_block({ block_id = existing.block_id })
    if err ~= nil then fail("focusing canvas failed: " .. tostring(err)) end
    return { block_id = existing.block_id, opened = false }
  end

  local w, err = rex.session.new_window({
    window_label = "workflow",
    layout = shell_layout(cfg.canvas_label, { cfg.bin, "canvas" }, args.cwd, false),
  })
  if w == nil then fail("opening canvas failed: " .. tostring(err)) end
  return { block_id = w.block_ids[1], window_id = w.window_id, opened = true }
end

-- Bring up the canvas of one run: its own canvas pane when it exists, else a new canvas window
-- for that run in the invoking session.
local function show_run_canvas(ctx, snap)
  local cfg = M.config
  if snap.canvas_block ~= nil then
    local ok = focus_anywhere(ctx, snap.canvas_block, snap.rex_session)
    if ok then return { run_id = snap.run_id, block_id = snap.canvas_block, opened = false } end
  end
  local w, err = rex.session.new_window({
    window_label = "workflow",
    layout = shell_layout(cfg.canvas_label, { cfg.bin, "canvas", "--run", snap.run_id }, snap.repo, false),
  })
  if w == nil then fail("opening the canvas of " .. snap.run_id .. " failed: " .. tostring(err)) end
  return { run_id = snap.run_id, block_id = w.block_ids[1], opened = true }
end

-- workflow_gates: pick a pending gate and jump to its run's canvas. Deliberately takes no decision
-- argument: gates are decided only by a keypress in the canvas.
local function jump_to_gate(ctx, args)
  cfg_or_fail()
  local gates = {}
  for _, snap in ipairs(load_runs()) do
    for _, n in ipairs(snap.nodes or {}) do
      if n.type == "gate" and n.status == "waiting on you" then
        gates[#gates + 1] = { snap = snap, node = n }
      end
    end
  end
  if #gates == 0 then return inform("rex-wf: no gate is waiting on you") end

  local chosen = gates[1]
  if #gates > 1 then
    local items = {}
    for i, g in ipairs(gates) do
      items[i] = {
        id = tostring(i),
        title = g.node.label or g.node.id,
        subtitle = (g.snap.workflow or "") .. " · " .. g.snap.run_id .. " · iter " .. tostring(g.node.iter or "?"),
      }
    end
    local id, reason = rex.ui.pick({ title = "Jump to a pending gate (opens the canvas; decides nothing)", items = items })
    if id == nil then return prompt_result(reason) end
    chosen = gates[tonumber(id)]
    if chosen == nil then return { cancelled = true } end
  end

  local res = show_run_canvas(ctx, chosen.snap)
  res.gate = chosen.node.id
  return res
end

-- Panes that need a human, most urgent first: agents that need you (blocked or held), quiet
-- agents, then pending gates and other held nodes (shown on the canvas).
local function attention_targets(runs)
  local buckets = { {}, {}, {} }
  for _, snap in ipairs(runs) do
    for _, n in ipairs(snap.nodes or {}) do
      local t = nil
      if n.type == "agent" and n.status == "needs you" and n.block_id ~= nil then
        t = { rank = 1, block_id = n.block_id }
      elseif n.type == "agent" and n.status == "quiet" and n.block_id ~= nil then
        t = { rank = 2, block_id = n.block_id }
      elseif n.status == "needs you" or n.status == "waiting on you" then
        t = { rank = 3 }
      end
      if t ~= nil then
        t.snap = snap
        t.node = n
        t.key = snap.run_id .. "/" .. n.id
        local b = buckets[t.rank]
        b[#b + 1] = t
      end
    end
  end
  local out = {}
  for _, b in ipairs(buckets) do
    for _, t in ipairs(b) do out[#out + 1] = t end
  end
  return out
end

-- workflow_focus_blocked: focus the next pane that needs attention. Pressing it again moves on to
-- the following one, wrapping around.
local function focus_blocked(ctx, args)
  cfg_or_fail()
  local targets = attention_targets(load_runs())
  if #targets == 0 then
    M.last_focus = nil
    return inform("rex-wf: nothing needs you right now")
  end

  local start = 1
  if M.last_focus ~= nil then
    for i, t in ipairs(targets) do
      if t.key == M.last_focus then
        start = (i % #targets) + 1
        break
      end
    end
  end

  for step = 0, #targets - 1 do
    local t = targets[((start - 1 + step) % #targets) + 1]
    local res = nil
    if t.block_id ~= nil then
      -- Attached panes live in the user's own sessions; spawned ones in the run's session.
      if focus_anywhere(ctx, t.block_id, t.snap.rex_session) then
        res = { run_id = t.snap.run_id, node = t.node.id, block_id = t.block_id, status = t.node.status }
      end
    else
      res = show_run_canvas(ctx, t.snap)
      res.node = t.node.id
      res.status = t.node.status
    end
    if res ~= nil then
      M.last_focus = t.key
      return res
    end
  end
  return inform("rex-wf: the panes that need you could not be focused")
end

-- Folder of the invoking pane: args.cwd, else the directory its program last reported (OSC 7).
local function invoking_dir(ctx, args)
  if type(args.cwd) == "string" and args.cwd ~= "" then return args.cwd end
  if ctx.session_id == nil or ctx.block_id == nil then return nil end
  local ok, res = pcall(rex.call, "com.superlogical.terminal.pwd", { session_id = ctx.session_id, block_id = ctx.block_id, args = {} })
  if not ok or type(res) ~= "table" or type(res.pwd) ~= "string" then return nil end
  local p = res.pwd
  if p:sub(1, 7) == "file://" then
    p = p:gsub("^file://[^/]*", "")
    p = p:gsub("%%(%x%x)", function(h) return string.char(tonumber(h, 16)) end)
  end
  if p == "" then return nil end
  return p
end

-- workflow_open: focus the home screen of this session, or open `rex-wf` (no args: the home
-- screen) in a new window, in the invoking pane's folder so it shows that repo.
local function open_home(ctx, args)
  local cfg = cfg_or_fail()
  args = args or {}

  local existing, ferr = find_placed(cfg.home_label)
  if ferr ~= nil then fail("listing blocks failed: " .. tostring(ferr)) end
  if existing ~= nil then
    local _, err = rex.session.focus_block({ block_id = existing.block_id })
    if err ~= nil then fail("focusing the home screen failed: " .. tostring(err)) end
    return { block_id = existing.block_id, opened = false }
  end

  local dir = invoking_dir(ctx, args)
  local w, err = rex.session.new_window({
    window_label = "workflow",
    layout = shell_layout(cfg.home_label, { cfg.bin }, dir, false),
  })
  if w == nil then fail("opening the home screen failed: " .. tostring(err)) end
  return { block_id = w.block_ids[1], window_id = w.window_id, opened = true, cwd = dir }
end

local function repo_root(dir)
  local r = rex.exec({ "git", "-C", dir, "rev-parse", "--show-toplevel" }, { timeout = 10 })
  if r ~= nil and r.ok and trim(r.stdout) ~= "" then return trim(r.stdout) end
  return dir
end

local function list_workflows(repo)
  local dir = repo .. "/.rex-wf/workflows"
  local r = rex.exec({ "/bin/ls", "-1", dir }, { timeout = 10 })
  local out = {}
  if r == nil or not r.ok then return out, dir end
  for line in r.stdout:gmatch("[^\n]+") do
    local name = line:match("^(.+)%.json$")
    if name ~= nil then out[#out + 1] = { name = name, file = dir .. "/" .. line } end
  end
  table.sort(out, function(a, b) return a.name < b.name end)
  return out, dir
end

-- Same shape as the CLI's run ids: <slug>-<mmdd>-<hhmm>-<rand>, matching ^[a-z0-9][a-z0-9-]{2,40}$.
local seeded = false
local function new_run_id(name)
  if not seeded then
    math.randomseed(os.time())
    seeded = true
  end
  local slug = name:lower():gsub("[^a-z0-9]+", "-"):gsub("^%-+", ""):gsub("%-+$", ""):sub(1, 20)
  slug = slug:gsub("%-+$", "")
  if slug == "" then slug = "run" end
  local alphabet = "abcdefghijklmnopqrstuvwxyz0123456789"
  local rand = ""
  for _ = 1, 4 do
    local i = math.random(1, #alphabet)
    rand = rand .. alphabet:sub(i, i)
  end
  return slug .. "-" .. os.date("%m%d-%H%M") .. "-" .. rand
end

-- Wait (without rex.sleep, which the config file lacks) until runs.json names the run's session.
local function wait_for_session(run_id, seconds)
  local tries = math.floor((seconds or 0) * 2)
  for _ = 1, tries do
    local e = runs_index()[run_id]
    if type(e) == "table" then
      if type(e.rex_session) == "string" and e.rex_session ~= "" then return e.rex_session end
      if e.status ~= nil and e.status ~= "active" then return nil end
    end
    rex.exec({ "/bin/sleep", "0.5" }, { timeout = 5 })
  end
  return nil
end

-- workflow_run: pick a workflow of the invoking pane's repo, ask for the task, and start the run
-- in a visible pane (so validation errors and progress stay readable). Then switch to the run's
-- Rex session once the engine has created it.
local function start_run(ctx, args)
  local cfg = cfg_or_fail()
  args = args or {}
  local dir = invoking_dir(ctx, args)
  if dir == nil then
    return inform("rex-wf: run this from a pane inside your repo (its folder is unknown), or pass cwd")
  end
  local repo = repo_root(dir)

  local workflows, wdir = list_workflows(repo)
  local chosen = nil
  if type(args.workflow) == "string" and args.workflow ~= "" then
    for _, w in ipairs(workflows) do
      if w.name == args.workflow then chosen = w end
    end
    if chosen == nil then return inform("rex-wf: no workflow " .. args.workflow .. " in " .. wdir) end
  elseif #workflows == 0 then
    return inform("rex-wf: no workflows in " .. wdir .. " (create one: rex-wf new solo --out .rex-wf/workflows/solo.json)")
  elseif #workflows == 1 then
    chosen = workflows[1]
  else
    local items = {}
    for i, w in ipairs(workflows) do items[i] = { id = tostring(i), title = w.name, subtitle = w.file } end
    local id, reason = rex.ui.pick({ title = "Run which workflow? (" .. repo .. ")", items = items })
    if id == nil then return prompt_result(reason) end
    chosen = workflows[tonumber(id)]
    if chosen == nil then return { cancelled = true } end
  end

  local input = args.input
  if type(input) ~= "string" then
    local text, reason = rex.ui.input({ title = "Task for " .. chosen.name, placeholder = "What should the agents do?" })
    if text == nil then return prompt_result(reason) end
    input = text
  end

  local run_id = new_run_id(chosen.name)
  -- Positional parameters keep the task text away from shell parsing; --opt="$n" keeps each value in
  -- its option's argv entry, so a task starting with "-" is never read as an option.
  local script = '"$0" run "$1" --run-id="$2" --input="$3"; s=$?; echo; '
    .. 'if [ "$s" -eq 0 ]; then echo "rex-wf: run $2 started. You can close this pane."; '
    .. 'else echo "rex-wf: run failed (exit $s). Close this pane when done."; fi'
  local w, err = rex.session.new_window({
    window_label = "rex-wf run",
    layout = shell_layout("rex-wf run " .. run_id, { "/bin/sh", "-c", script, cfg.bin, chosen.file, run_id, input }, repo, true),
  })
  if w == nil then fail("opening the run pane failed: " .. tostring(err)) end

  local session_id = wait_for_session(run_id, cfg.switch_wait)
  if session_id ~= nil and session_id ~= ctx.session_id then
    pcall(rex.client.queue, "session.select", { session_id = session_id })
  end
  return { run_id = run_id, workflow = chosen.name, repo = repo, block_id = w.block_ids[1], rex_session = session_id }
end

local ACTIONS = {
  {
    name = "workflow_open",
    title = "Workflow: Open",
    description = "Open the rex-wf home screen: what needs you, running runs, this repo's workflows, templates and recent runs.",
    keywords = "rex-wf workflow open home start runs dashboard new template",
    args = { ["cwd"] = "string?" },
    run = open_home,
  },
  {
    name = "workflow_canvas",
    title = "Workflow: Open Canvas",
    description = "Open the rex-wf canvas in this session, or focus it if it is already open.",
    keywords = "rex-wf workflow canvas graph agents",
    args = { ["cwd"] = "string?" },
    run = open_canvas,
  },
  {
    name = "workflow_run",
    title = "Workflow: Run…",
    description = "Pick a workflow of this pane's repo, type the task, and start a rex-wf run.",
    keywords = "rex-wf workflow run start launch task",
    args = { ["cwd"] = "string?", ["workflow"] = "string?", ["input"] = "string?" },
    run = start_run,
  },
  {
    name = "workflow_gates",
    title = "Workflow: Go to Pending Gate…",
    description = "Jump to the canvas of a gate that is waiting on you. Decide it there with a key; this never decides.",
    keywords = "rex-wf workflow gate approve review pending decision",
    run = jump_to_gate,
  },
  {
    name = "workflow_focus_blocked",
    title = "Workflow: Focus Next Pane That Needs You",
    description = "Focus the next blocked or quiet agent pane, or the canvas of a pending gate. Repeat to cycle.",
    keywords = "rex-wf workflow blocked quiet needs attention focus agent",
    run = focus_blocked,
  },
}

local function key_map(cfg)
  local keys = cfg.keys
  if keys == nil or keys == false then return {} end
  if keys == "leader" then
    local leader = (type(cfg.leader) == "string" and cfg.leader ~= "") and cfg.leader or defaults.leader
    local out = {}
    for action, k in pairs(LEADER_KEYS) do out[action] = leader .. ">" .. k end
    return out
  end
  if keys == "direct" or keys == true then return DIRECT_KEYS end
  if type(keys) == "table" then return keys end
  fail("keys must be false, \"leader\", \"direct\" or a table of action = key")
end

function M.setup(opts)
  M.config = merge(defaults, opts)
  local cfg = M.config

  for _, a in ipairs(ACTIONS) do
    rex.action({
      name = a.name,
      title = a.title,
      description = a.description,
      category = cfg.category,
      keywords = a.keywords,
      args = a.args,
      run = a.run,
    })
  end

  for action, key in pairs(key_map(cfg)) do
    if type(key) == "string" and key ~= "" then rex.bind(key, action) end
  end
  return M
end

-- Exposed for the offline test harness (test/lua/harness.lua); not part of the public API.
M._internal = {
  attention_targets = attention_targets,
  new_run_id = new_run_id,
  key_map = key_map,
  invoking_dir = invoking_dir,
}

return M
