-- rex_workflow: plain-Lua Rex integration for rex-wf.
--
-- Load it from your Rex init.lua with two lines (`rex-wf init-lua` shows and, with your consent,
-- adds them):
--   package.path = "/path/to/rex-workflow/rex/lua/?.lua;/path/to/rex-workflow/rex/lua/?/init.lua;" .. package.path
--   require("rex_workflow").setup({ bin = "/path/to/rex-workflow/bin/rex-wf", node = "/path/to/node" })
--
-- Palette actions (category "Workflow"):
--   workflow_open           open the rex-wf home screen here (runs, gates, workflows), or focus it
--   workflow_canvas         open the rex-wf canvas here, or focus it if it is already open
--   workflow_run            pick a saved workflow or a template for this pane's repo, preview it,
--                           type the task, then start it (or save it as a workflow), or try a demo
--   workflow_needs_you      pick a task needing attention across runs
--   workflow_gates          jump to the canvas of a pending gate (never decides it)
--   workflow_focus_blocked  focus the next pane that needs you (blocked agent, quiet agent, gate)
--   workflow_return_canvas  go back to the canvas that opened this agent pane
--
-- Rex facts this module relies on (checked by experiment and in the Rex Lua reference):
--   * Rex runs Lua 5.1. Action names hold only lowercase letters, digits and underscores.
--   * io.popen / os.execute do not exist; rex.exec(argv, opts) runs a command and captures stdout.
--   * rex.sleep / rex.after / rex.wait do not exist in the config file.
--   * rex.ui.pick / rex.ui.input work only inside an action's run.
--   * rex.client.queue(name, args) runs a client action (session.select) after run returns.
--   * There is no notification API, so messages are shown as a one-item palette pick.
--   * A prompt called through pcall returns nil, "failed" without asking anyone, so prompts are
--     always called directly; rex.client.queue and rex.call may raise and stay wrapped in pcall.
local M = {}

M.VERSION = "0.6.0"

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
  path = nil,             -- extra PATH folders (rex, agent CLIs), ":"-separated; init-lua records them
  state_dir = nil,        -- rex-wf state dir (default: $REX_WF_STATE_DIR or ~/.local/state/rex-wf)
  -- Rex server address (e.g. unix:///tmp/iso/rex.sock). When set, rex-wf and its panes get it as
  -- REX_SERVER and REX_WF_REX_SERVER, so they talk to this server rather than autostarting the default.
  server = nil,
  -- Extra environment for rex-wf and the panes it opens, e.g. { REX_WF_PROVIDERS = "codex" } to
  -- offer only some agent CLIs. Values must be strings; the keys above win over these.
  env = nil,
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
  -- workflow_run's execs, kept short: a Rex action has 30 s in all.
  preview_timeout = 10,   -- seconds for `rex-wf preview --json`
  panes_timeout = 8,      -- seconds for `rex-wf panes --json`
  save_timeout = 10,      -- seconds for `rex-wf new … --out` (Save as workflow)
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

-- Older clients may have no prompts. Never put a prompt inside pcall.
local function pick(spec)
  if not rex.ui or not rex.ui.pick then return nil, "unsupported" end
  return rex.ui.pick(spec)
end

local function input_prompt(spec)
  if not rex.ui or not rex.ui.input then return nil, "unsupported" end
  return rex.ui.input(spec)
end

-- Rex has no toast API: show the message as the title of a one-item palette pick. Called directly
-- (never through pcall, where Rex refuses prompts). The result says whether anyone saw it, so a
-- scripted `rex do` (no app connected: reason "no_client") still gets the message.
local function inform(msg)
  local id, reason = pick({ title = msg, items = { { id = "ok", title = "OK" } } })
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

-- A refused argument or request: the message, marked failed so a script can tell it from a
-- message shown on success.
local function refuse(msg)
  local r = inform(msg)
  r.failed = true
  return r
end

-- Workflow actions run rex-wf on this machine, in the invoking pane's folder: a session served
-- by another host has neither. Returns the refusal, or nil for a local session.
local function remote_refusal(ctx)
  if ctx ~= nil and ctx.server ~= nil then
    return refuse("rex-wf: this session runs on another host; Workflow actions support sessions on this machine only")
  end
  return nil
end

-- PATH for rex-wf and its panes. The Rex server may have been started by launchd with a bare PATH
-- (/usr/bin:/bin:/usr/sbin:/sbin), where neither `rex` nor the agent CLIs are: node's folder
-- first (bin/rex-wf runs `node`), then the folders init-lua recorded (`path`), the server's PATH,
-- and the usual install folders last (they never shadow anything). When the recorded folders
-- already list node's folder, it keeps its place among them (they are in the user's PATH order):
-- moving it first would let an older agent CLI next to node shadow the one the user's shell runs.
-- (The module's own rex-wf commands do not depend on this order: see cli_argv.)
-- nil when neither node nor path is configured (the pane keeps Rex's own environment).
local function search_path()
  local cfg = M.config
  local has_node = type(cfg.node) == "string" and cfg.node ~= ""
  local has_path = type(cfg.path) == "string" and cfg.path ~= ""
  if not has_node and not has_path then return nil end
  local parts, seen = {}, {}
  local function add(list)
    for dir in tostring(list):gmatch("[^:]+") do
      if not seen[dir] then
        seen[dir] = true
        parts[#parts + 1] = dir
      end
    end
  end
  local recorded = {}
  if has_path then
    for dir in cfg.path:gmatch("[^:]+") do recorded[dir] = true end
  end
  if has_node and not recorded[dirname(cfg.node)] then add(dirname(cfg.node)) end
  if has_path then add(cfg.path) end
  add(os.getenv("PATH") or "/usr/bin:/bin:/usr/sbin:/sbin")
  local home = os.getenv("HOME")
  if home ~= nil and home ~= "" then add(home .. "/.local/bin") end
  add("/opt/homebrew/bin:/usr/local/bin")
  return table.concat(parts, ":")
end

-- Environment for panes the module opens.
local function pane_env()
  local cfg = M.config
  local env = {}
  local any = false
  if type(cfg.env) == "table" then
    for k, v in pairs(cfg.env) do
      if type(k) == "string" and type(v) == "string" then
        env[k] = v
        any = true
      end
    end
  end
  local p = search_path()
  if p ~= nil then
    env.PATH = p
    any = true
  end
  -- bin/rex-wf runs the first `node` on PATH (an earlier recorded folder may hold an older one)
  -- unless REX_WF_NODE_BIN names one: a bin cli_argv cannot bypass (a symlink, a shim), and every
  -- rex-wf that Home or the editor starts, then run on the configured node.
  if type(cfg.node) == "string" and cfg.node ~= "" then
    env.REX_WF_NODE_BIN = cfg.node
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
  -- Never report unreadable state as "nothing needs you".
  if not rex.json then fail("this Rex version lacks rex.json; run rex-wf in a terminal") end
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

-- The argv that runs `rex-wf <args...>`. bin/rex-wf runs the bare `node` on PATH, and PATH keeps
-- the recorded tool folders in the user's order, so an older node in an earlier folder would win
-- over the configured one. With `node` set and bin being a checkout's bin/rex-wf, run its entry
-- point on that node directly, exactly as bin/rex-wf does; otherwise run bin.
local function cli_argv(args)
  local cfg = M.config
  local argv = { cfg.bin }
  local root = type(cfg.node) == "string" and cfg.node ~= "" and cfg.bin:match("^(.*)/bin/rex%-wf$")
  if root then
    local entry = root .. "/src/cli/index.ts"
    local f = io.open(entry, "r")
    if f ~= nil then
      f:close()
      argv = { cfg.node, "--no-warnings=ExperimentalWarning", entry }
    end
  end
  for i = 1, #(args or {}) do argv[#argv + 1] = args[i] end
  return argv
end

-- Run `rex-wf <args...>` (in `cwd` when given) and return rex.exec's result, or nil and an error.
local function exec_cli(args, timeout, cwd)
  if not rex.exec then return nil, "rex-wf: this Rex version lacks rex.exec" end
  local cfg = M.config
  local argv = cli_argv(args)
  local opts = { env = exec_env(), timeout = timeout or cfg.exec_timeout }
  if cwd ~= nil then opts.cwd = cwd end
  local r, err = rex.exec(argv, opts)
  if r == nil then return nil, "could not run " .. cfg.bin .. ": " .. tostring(err) end
  return r
end

-- The error for a failed rex-wf exec, with what it printed (stderr first).
local function cli_failure(args, r)
  local why = r.timed_out and "timed out" or trim((r.stderr or "") ~= "" and r.stderr or r.stdout)
  return "rex-wf " .. table.concat(args, " ") .. " failed: " .. why
end

-- Run `rex-wf <args...>` and return its stdout, or nil and an error message.
local function run_cli(args, timeout, cwd)
  local r, err = exec_cli(args, timeout, cwd)
  if r == nil then return nil, err end
  if not r.ok then return nil, cli_failure(args, r) end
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

-- Where block_id is now: { session_id, window_id (nil when it is in no window) }, or nil when it is gone.
-- target.resolve looks in every session; session.* methods only work on sessions this action's
-- connection is attached to (the invoking one).
local function locate_block(block_id)
  local res = rex.call("target.resolve", { kinds = { "block" }, queries = { block_id }, scope = { session = block_id } })
  local r = res and res.results and res.results[1]
  if r == nil or r.status ~= "resolved" or r.target == nil then return nil end
  return r.target
end

-- Focus a block of any session. For one the connection is not attached to, attach just for this call.
local function focus_block(session_id, block_id)
  local args = { session_id = session_id, block_id = block_id }
  local r, err = rex.session.focus_block(args)
  if r ~= nil or not tostring(err):find("not attached", 1, true) then return err end
  local attached, aerr = rex.call("session.attach", { session_id = session_id })
  if attached == nil then return aerr or "could not attach to its session" end
  r, err = rex.session.focus_block(args)
  rex.call("session.detach", { session_id = session_id })
  return err
end

-- Focus a block in any session; switch the invoking app to that session when it is another one.
-- Never sends input to the block.
local function focus_anywhere(ctx, block_id)
  local at = locate_block(block_id)
  if at == nil then return false, "pane " .. tostring(block_id) .. " no longer exists" end
  if at.window_id == nil then return false, "pane " .. tostring(block_id) .. " is not in a window" end
  -- The switch first: without it, the other session's focus must stay as it is.
  if at.session_id ~= ctx.session_id then
    local ok, qerr = pcall(rex.client and rex.client.queue, "session.select", { session_id = at.session_id, window_id = at.window_id })
    if not ok then return false, "the pane is in another session and switching to it failed: " .. tostring(qerr) end
  end
  local err = focus_block(at.session_id, block_id)
  if err ~= nil then return false, "focusing the pane failed: " .. tostring(err) end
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
  local remote = remote_refusal(ctx)
  if remote ~= nil then return remote end

  local existing, ferr = find_placed(cfg.canvas_label)
  if ferr ~= nil then fail("listing blocks failed: " .. tostring(ferr)) end
  if existing ~= nil then
    local _, err = rex.session.focus_block({ block_id = existing.block_id })
    if err ~= nil then fail("focusing canvas failed: " .. tostring(err)) end
    return { block_id = existing.block_id, opened = false }
  end

  local w, err = rex.session.new_window({
    window_label = "workflow",
    layout = shell_layout(cfg.canvas_label, cli_argv({ "canvas" }), args.cwd, false),
  })
  if w == nil then fail("opening canvas failed: " .. tostring(err)) end
  return { block_id = w.block_ids[1], window_id = w.window_id, opened = true }
end

-- Revalidate the exact inbox target, then focus a canvas that acknowledged selection or open one.
local function show_run_canvas(ctx, snap, node)
  local tail = { "--run", snap.run_id, "--node", node.id, "--iter", tostring(node.iter) }
  if node.type == "gate" and node.status == "waiting on you" then tail[#tail + 1] = "--pending-gate" end
  local argv = { "focus" }
  for _, arg in ipairs(tail) do argv[#argv + 1] = arg end
  local out, err = run_cli(argv)
  if out == nil then fail(err) end
  local result = decode_json(out)
  if type(result) ~= "table" then fail("rex-wf focus printed something that is not JSON") end
  if result.status == "stale" then return nil end
  if result.status ~= "current" then fail("rex-wf focus returned an unknown status") end
  local handled = result.handled or {}
  local function show(block)
    if focus_anywhere(ctx, block) then
      return { run_id = snap.run_id, block_id = block, opened = false }
    end
  end
  for _, block in ipairs(handled) do
    if block == snap.canvas_block then
      local res = show(block)
      if res ~= nil then return res end
    end
  end
  for _, block in ipairs(handled) do
    if block ~= snap.canvas_block then
      local res = show(block)
      if res ~= nil then return res end
    end
  end
  argv[1] = "canvas"
  local w, werr = rex.session.new_window({
    window_label = "workflow",
    layout = shell_layout(M.config.canvas_label, cli_argv(argv), snap.repo, false),
  })
  if w == nil then fail("opening the canvas of " .. snap.run_id .. " failed: " .. tostring(werr)) end
  return { run_id = snap.run_id, block_id = w.block_ids[1], opened = true }
end

-- Panes that need a human, most urgent first: agents that need you (blocked or held), quiet
-- agents, then pending gates and other held nodes (shown on the canvas).
local function attention_targets(runs)
  local buckets = { {}, {}, {} }
  for _, snap in ipairs(runs) do
    for _, n in ipairs(snap.nodes or {}) do
      local t = nil
      if snap.state == "ended" then
        -- Finished runs have no inbox targets.
      elseif n.type == "agent" and n.status == "needs you" and n.block_id ~= nil then
        t = { rank = 1, block_id = n.block_id }
      elseif n.type == "agent" and n.status == "quiet" and n.block_id ~= nil then
        t = { rank = 2, block_id = n.block_id }
      elseif n.status == "needs you" or n.status == "waiting on you" or n.status == "quiet" or #(n.holds or {}) > 0 then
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

local function pick_attention(ctx, gates_only)
  cfg_or_fail()
  local remote = remote_refusal(ctx)
  if remote ~= nil then return remote end
  for attempt = 1, 2 do
    local targets, items = {}, {}
    for _, t in ipairs(attention_targets(load_runs())) do
      local n, snap = t.node, t.snap
      if not gates_only or (n.type == "gate" and n.status == "waiting on you") then
        targets[#targets + 1] = t
        local hold = (n.holds or {})[1]
        local reason = n.status == "waiting on you" and "your decision" or (n.detail or n.status)
        if hold then reason = hold.reason:gsub("_", " ") .. ": " .. hold.detail end
        items[#items + 1] = {
          id = tostring(#targets),
          title = n.label or n.id,
          subtitle = (snap.repo or "") .. " · " .. (snap.workflow or "") .. " · "
            .. reason:match("^[^\n]*") .. " → " .. snap.run_id .. "/" .. n.id .. " · iter " .. tostring(n.iter),
        }
      end
    end
    if #targets == 0 then
      if attempt > 1 then return inform("rex-wf: that target is stale; nothing else needs you") end
      return inform(gates_only and "rex-wf: no gate is waiting on you" or "rex-wf: nothing needs you right now")
    end

    local chosen = targets[1]
    if #targets > 1 or not gates_only or attempt > 1 then
      local title = gates_only and "Go to Pending Gate" or "Needs you"
      if attempt > 1 then title = "Target is stale · " .. title end
      local id, reason = pick({ title = title, items = items })
      if id == nil then return prompt_result(reason) end
      chosen = targets[tonumber(id)]
      if chosen == nil then return { cancelled = true } end
    end
    local res = show_run_canvas(ctx, chosen.snap, chosen.node)
    if res ~= nil then
      res.node = chosen.node.id
      res.iter = chosen.node.iter
      if gates_only then res.gate = res.node end
      return res
    end
  end
  return inform("rex-wf: that target is stale; open the picker again for current targets")
end

-- workflow_focus_blocked: focus the next pane that needs attention. Pressing it again moves on to
-- the following one, wrapping around.
local function focus_blocked(ctx, args)
  cfg_or_fail()
  local remote = remote_refusal(ctx)
  if remote ~= nil then return remote end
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
      if focus_anywhere(ctx, t.block_id) then
        res = { run_id = t.snap.run_id, node = t.node.id, block_id = t.block_id, status = t.node.status }
      end
    else
      res = show_run_canvas(ctx, t.snap, t.node)
      if res ~= nil then
        res.node = t.node.id
        res.status = t.node.status
      end
    end
    if res ~= nil then
      M.last_focus = t.key
      return res
    end
  end
  return inform("rex-wf: the panes that need you could not be focused")
end

-- The canvas jumps rex-wf recorded (src/engine/canvasReturn.ts), newest first.
local function canvas_returns()
  local text = read_file(state_dir() .. "/canvas-returns.json")
  if text == nil then return {} end
  local doc = decode_json(text)
  if type(doc) ~= "table" or type(doc.returns) ~= "table" then return {} end
  return doc.returns
end

-- workflow_return_canvas: go back to the canvas that opened this pane, or, from any other pane, to
-- the canvas left last. The canvas keeps its selection while the user is away, so only focus moves.
local function return_canvas(ctx)
  cfg_or_fail()
  local remote = remote_refusal(ctx)
  if remote ~= nil then return remote end
  local returns = canvas_returns()
  local rec = returns[1]
  for _, r in ipairs(returns) do
    if type(r) == "table" and r.target == ctx.block_id then
      rec = r
      break
    end
  end
  if type(rec) ~= "table" or type(rec.block_id) ~= "string" then
    return refuse("rex-wf: no canvas to return to; open an agent from a canvas first")
  end
  local ok, why = focus_anywhere(ctx, rec.block_id)
  if not ok then return refuse("rex-wf: could not return to the canvas of " .. tostring(rec.run_id) .. ": " .. tostring(why)) end
  return { run_id = rec.run_id, node = rec.selected_node, block_id = rec.block_id }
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
  local remote = remote_refusal(ctx)
  if remote ~= nil then return remote end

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
    layout = shell_layout(cfg.home_label, cli_argv(), dir, false),
  })
  if w == nil then fail("opening the home screen failed: " .. tostring(err)) end
  return { block_id = w.block_ids[1], window_id = w.window_id, opened = true, cwd = dir }
end

-- The git top level of dir (the key choices.json uses), or nil outside a git repository.
local function repo_root(dir)
  local r = rex.exec({ "git", "-C", dir, "rev-parse", "--show-toplevel" }, { timeout = 10 })
  if r ~= nil and r.ok and trim(r.stdout) ~= "" then return trim(r.stdout) end
  return nil
end

-- dir with symlinks resolved (the key choices.json uses for a folder outside Git), else dir as it is.
local function real_dir(dir)
  local r = rex.exec({ "/bin/pwd", "-P" }, { timeout = 10, cwd = dir })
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

---------------------------------------------------------------------------------------------------
-- workflow_run: source → `rex-wf preview --json` → agents / open panes → task → confirmation →
-- Start (a launcher window running `rex-wf run`) or Save as workflow (`rex-wf new … --out`).
-- Nothing is written before Start or Save: preview and panes are read-only.

local PRESETS = {
  { id = "solo", title = "Solo", subtitle = "one agent in a new worktree; you approve the merge" },
  { id = "pair", title = "Pair", subtitle = "a coder and a reviewer; you approve the merge" },
  { id = "discuss", title = "Discuss", subtitle = "two agents talk it through; no managed merge" },
  { id = "panel", title = "Panel", subtitle = "several agents answer, one synthesizes; no managed merge" },
}
local MORE_TEMPLATES = {
  { id = "team", title = "Team", subtitle = "planner, parallel coders, reviewer; you approve the merge" },
  { id = "gated", title = "Gated", subtitle = "team with plan, escalation and landing gates" },
  { id = "race", title = "Race", subtitle = "coders race on the same task; a judge picks one" },
  { id = "lead", title = "Lead", subtitle = "a lead agent with a researcher and helpers" },
}
local TEMPLATE_TITLES = {}
for _, t in ipairs(PRESETS) do TEMPLATE_TITLES[t.id] = t.title end
for _, t in ipairs(MORE_TEMPLATES) do TEMPLATE_TITLES[t.id] = t.title end
local TEMPLATE_LIST = "solo, pair, discuss, panel, team, gated, race, lead"

-- Templates whose --coders list is a pool (its length is how many agents run): the pool's node
-- pattern, its default size, and the roles --coders does not fill (TEMPLATE_ROLES in src/cli/new.ts).
local POOLS = {
  panel = { pattern = "^panel_%d+$", size = 3, roles = { "synthesize" } },
  team = { pattern = "^coder_%d+$", size = 2, roles = { "planner", "reviewer" } },
  gated = { pattern = "^coder_%d+$", size = 2, roles = { "planner", "reviewer" } },
  race = { pattern = "^coder_%d+$", size = 3, roles = { "judge" } },
  lead = { pattern = "^helper_%d+$", size = 2, roles = { "lead", "researcher" } },
}
local PROVIDER_NAMES = { claude = "Claude", agy = "Agy", codex = "Codex" }

-- launcherArgv's script (src/cli/launch.ts): with keep_open false the pane closes when the run
-- starts, and stays open as a login shell when it fails. Arguments are positional parameters,
-- never script text, so the task is never shell-parsed and a task starting with "-" stays the
-- value of its --input= entry.
local LAUNCH_SCRIPT = [["$0" "$@"; s=$?; if [ "$s" -eq 0 ]; then exit 0; fi; echo; echo "rex-wf: run failed (exit $s). Close this pane when done."; exec "${SHELL:-/bin/zsh}" -l]]

local function launcher_argv(bin, args)
  local argv = { "/bin/sh", "-c", LAUNCH_SCRIPT, bin }
  for _, a in ipairs(args) do argv[#argv + 1] = a end
  return argv
end

-- JSON null decodes to nil; treat "" the same.
local function str(v)
  if type(v) == "string" and v ~= "" then return v end
  return nil
end

local function sorted_keys(t)
  local keys = {}
  for k in pairs(t or {}) do
    if type(k) == "string" then keys[#keys + 1] = k end
  end
  table.sort(keys)
  return keys
end

local function string_list(v)
  if type(v) ~= "table" then return nil end
  local out = {}
  for _, x in ipairs(v) do
    if type(x) == "string" then out[#out + 1] = x end
  end
  if #out == 0 then return nil end
  return out
end

local function string_map(v)
  if type(v) ~= "table" then return nil end
  local out, any = {}, false
  for k, x in pairs(v) do
    if type(k) == "string" and type(x) == "string" then
      out[k] = x
      any = true
    end
  end
  if not any then return nil end
  return out
end

local function split_list(s)
  local out = {}
  for part in s:gmatch("[^,]+") do
    local p = trim(part)
    if p ~= "" then out[#out + 1] = p end
  end
  return out
end

-- A launch is what `rex-wf preview` / `rex-wf run` get: kind "template" (name = template) or
-- "file" (name = saved workflow), spec = their first argument, then the flags below.
local function template_launch(name)
  return { kind = "template", name = name, spec = "template:" .. name, params = {}, bindings = {} }
end

local function workflow_launch(name)
  return { kind = "file", name = name, spec = "workflow:" .. name, params = {}, bindings = {} }
end

-- What a single role can be given besides its agent: the flag, and where a launch (and choices.json) has it.
local ROLE_SETTINGS = { { "model", "models" }, { "effort", "efforts" }, { "profile", "profiles" } }

-- The roles of the other templates, which --coders fills in this order, and the agents that a
-- template has without --coders and --role (src/cli/new.ts).
local FILLED = { solo = { "worker" }, pair = { "coder", "reviewer" }, discuss = { "agent_a", "agent_b" } }
local DEFAULT_CODERS = {
  solo = { "claude" }, pair = { "claude", "agy" }, discuss = { "claude", "agy" }, panel = { "claude", "agy", "codex" },
  team = { "claude", "agy" }, gated = { "claude", "agy" }, race = { "claude", "agy", "codex" }, lead = { "claude", "agy" },
}
local DEFAULT_ROLES = { planner = "claude", reviewer = "claude", synthesize = "claude", judge = "claude", lead = "claude", researcher = "agy" }

-- The agent that does `role` in launch L; nil when it has no such role. `installed`: the agent
-- CLIs of this machine, which stand in for a default that is missing (nil: not known yet).
local function role_agent(L, role, installed)
  if L.roles ~= nil and L.roles[role] ~= nil then return L.roles[role] end
  local has = {}
  for _, p in ipairs(installed or {}) do has[p] = true end
  local function default(p)
    if p == nil or next(has) == nil or has[p] then return p end
    for _, c in ipairs(L.coders or {}) do
      if has[c] then return c end
    end
    return installed[1]
  end
  local given = L.coders ~= nil and #L.coders > 0
  local list = given and L.coders or DEFAULT_CODERS[L.name] or {}
  local pool, i = POOLS[L.name], nil
  if pool ~= nil then
    if not role:match(pool.pattern) then
      for _, r in ipairs(pool.roles) do
        if r == role then return default(DEFAULT_ROLES[role]) end
      end
      return nil
    end
    i = tonumber(role:match("%d+$"))
  else
    for n, r in ipairs(FILLED[L.name] or {}) do
      if r == role and #list > 0 then i = (n - 1) % #list + 1 end
    end
  end
  if i == nil or list[i] == nil then return nil end
  return given and list[i] or default(list[i])
end

-- What decides the agents of L, and the settings that single roles have, to compare or to go back to.
local function agents_of(L)
  local out = { name = L.name, coders = L.coders, roles = L.roles }
  for _, f in ipairs(ROLE_SETTINGS) do out[f[2]] = L[f[2]] end
  return out
end

-- The settings of `was` were for the agents that the roles had: L keeps those of the roles whose agent is the same.
local function keep_role_settings(L, was, installed)
  for _, f in ipairs(ROLE_SETTINGS) do
    local kept = {}
    for role, v in pairs(was[f[2]] or {}) do
      local agent = role_agent(L, role, installed)
      if agent ~= nil and agent == role_agent(was, role, installed) then kept[role] = v end
    end
    L[f[2]] = next(kept) ~= nil and kept or nil
  end
end

-- Template flags, in previewArgs order (src/cli/preview.ts); maps sorted for a stable argv.
local function template_flags(L)
  local out = {}
  if L.kind ~= "template" then return out end
  if L.coders ~= nil and #L.coders > 0 then out[#out + 1] = "--coders=" .. table.concat(L.coders, ",") end
  for _, k in ipairs(sorted_keys(L.roles)) do out[#out + 1] = "--role=" .. k .. "=" .. L.roles[k] end
  if L.gates ~= nil and #L.gates > 0 then out[#out + 1] = "--gates=" .. table.concat(L.gates, ",") end
  if L.plan then out[#out + 1] = "--plan" end
  if L.attach then out[#out + 1] = "--attach" end
  if L.synthesizer ~= nil then out[#out + 1] = "--synthesizer=" .. L.synthesizer end
  if L.max_rounds ~= nil then out[#out + 1] = string.format("--max-rounds=%d", L.max_rounds) end
  for _, f in ipairs(ROLE_SETTINGS) do
    for _, k in ipairs(sorted_keys(L[f[2]])) do out[#out + 1] = "--" .. f[1] .. "=" .. k .. "=" .. L[f[2]][k] end
  end
  return out
end

local function param_flags(L)
  local out = {}
  for _, k in ipairs(sorted_keys(L.params)) do out[#out + 1] = "--param=" .. k .. "=" .. L.params[k] end
  return out
end

-- `[spec, flags...]`, the same arguments previewArgs builds for `rex-wf preview` and `rex-wf run`.
local function launch_args(L)
  local out = { L.spec }
  for _, a in ipairs(template_flags(L)) do out[#out + 1] = a end
  for _, a in ipairs(param_flags(L)) do out[#out + 1] = a end
  for _, k in ipairs(sorted_keys(L.bindings)) do out[#out + 1] = "--bind=" .. k .. "=" .. L.bindings[k] end
  if L.layout ~= nil then out[#out + 1] = "--layout=" .. L.layout end
  return out
end

local function launch_key(L)
  return table.concat(launch_args(L), "\0")
end

-- The repo's last started choice (`<state>/choices.json`, written by `rex-wf run`; keyed by the
-- git top level, never holding pane ids), as a launch; nil when there is none.
local function last_launch(repo)
  local text = read_file(state_dir() .. "/choices.json")
  if text == nil then return nil end
  local doc = decode_json(text)
  if type(doc) ~= "table" then return nil end
  local c = doc[repo]
  if type(c) ~= "table" or str(c.source) == nil then return nil end
  local L
  local t = c.source:match("^template:(.+)$")
  if t ~= nil then
    if TEMPLATE_TITLES[t] == nil then return nil end
    L = template_launch(t)
    L.coders = string_list(c.coders)
    L.roles = string_map(c.roles)
    L.gates = string_list(c.gates)
    L.plan = c.plan == true
    L.attach = c.attach == true
    L.synthesizer = str(c.synthesizer)
    if type(c.max_rounds) == "number" then L.max_rounds = c.max_rounds end
    for _, f in ipairs(ROLE_SETTINGS) do L[f[2]] = string_map(c[f[2]]) end
  else
    local ref = c.source:match("^workflow:(.+)$")
    if ref == nil then return nil end
    -- workflow:<name> for .rex-wf/workflows/, workflow:<abs path> for any other file.
    local name = ref:match("([^/]+)%.json$") or ref:match("([^/]+)$") or ref
    L = { kind = "file", name = name, spec = c.source, params = {}, bindings = {} }
  end
  L.params = string_map(c.params) or {}
  if c.layout == "stage-splits" or c.layout == "tabs" then L.layout = c.layout end
  L.from_last = true
  return L
end

-- "Solo (codex)", "Discuss (open agents)", or a saved workflow's name.
local function launch_label(L)
  local title = L.kind == "template" and (TEMPLATE_TITLES[L.name] or L.name) or L.name
  local notes = {}
  if L.attach then notes[#notes + 1] = "open agents" end
  if L.coders ~= nil and #L.coders > 0 then
    local seen, uniq = {}, {}
    for _, c in ipairs(L.coders) do
      if not seen[c] then
        seen[c] = true
        uniq[#uniq + 1] = c
      end
    end
    notes[#notes + 1] = table.concat(uniq, ", ")
  end
  if #notes == 0 then return title end
  return title .. " (" .. table.concat(notes, "; ") .. ")"
end

-- `rex-wf preview <launch> --json`, run in the repo. Exit 1 still prints the preview (it is just
-- not ready); anything else is an error that carries rex-wf's stderr.
local function run_preview(repo, L)
  local args = { "preview" }
  for _, a in ipairs(launch_args(L)) do args[#args + 1] = a end
  args[#args + 1] = "--json"
  local r, err = exec_cli(args, M.config.preview_timeout, repo)
  if r == nil then return nil, err end
  if r.ok or r.code == 1 then
    local p = decode_json(r.stdout or "")
    if type(p) == "table" and p.version == 1 then return p end
    if r.ok then return nil, "rex-wf preview --json printed something that is not a launch preview" end
  end
  return nil, cli_failure(args, r)
end

local function workflow_name(p, L)
  return (type(p.workflow) == "table" and str(p.workflow.name)) or L.name
end

local function installed_providers(p)
  local out = {}
  local providers = type(p.providers) == "table" and p.providers or {}
  for _, d in ipairs(providers.detected or {}) do
    if type(d) == "table" and d.installed == true and str(d.provider) ~= nil then out[#out + 1] = d.provider end
  end
  return out
end

local function provider_mix(p)
  local names = {}
  local providers = type(p.providers) == "table" and p.providers or {}
  for _, prov in ipairs(providers.used or {}) do names[#names + 1] = PROVIDER_NAMES[prov] or tostring(prov) end
  if #names == 0 then return nil end
  return table.concat(names, " + ")
end

-- Run every agent of template launch L on one provider (a pool keeps its current size), or go
-- back to the template's own mix ("mix").
local function set_provider(L, provider, p)
  if provider == "mix" then
    L.coders, L.roles = nil, nil
    return
  end
  local pool = POOLS[L.name]
  if pool == nil then
    L.coders, L.roles = { provider }, nil
    return
  end
  local n = 0
  for _, r in ipairs(p.roles or {}) do
    if type(r) == "table" and type(r.node) == "string" and r.node:match(pool.pattern) then n = n + 1 end
  end
  if n == 0 then n = (L.coders and #L.coders > 0) and #L.coders or pool.size end
  L.coders, L.roles = {}, {}
  for i = 1, n do L.coders[i] = provider end
  for _, role in ipairs(pool.roles) do L.roles[role] = provider end
end

local function apply_provider(L, provider, p)
  local was = agents_of(L)
  set_provider(L, provider, p)
  keep_role_settings(L, was, installed_providers(p))
end

-- Which agent runs a template: one row per installed provider (the first detected is the
-- default), plus the template's own mix when it has several roles. Returns the id, or nil and
-- the prompt's reason.
local function pick_provider(L, p, title)
  local items = {}
  for _, prov in ipairs(installed_providers(p)) do
    items[#items + 1] = { id = prov, title = PROVIDER_NAMES[prov] or prov, subtitle = "every agent runs " .. prov }
  end
  if L.name ~= "solo" then
    items[#items + 1] = {
      id = "mix",
      title = "Template default",
      subtitle = L.default_mix and ("the template's mix: " .. L.default_mix) or "the template's own mix of installed agents",
    }
  end
  local id, reason = pick({ title = title, items = items })
  if id == nil then return nil, reason end
  apply_provider(L, id, p)
  return id
end

local function can_pick_provider(L, p)
  if L.kind ~= "template" or L.attach then return false end
  local n = #installed_providers(p)
  local missing = type(p.providers) == "table" and p.providers.missing or nil
  return n > 1 or (n == 1 and type(missing) == "table" and #missing > 0)
end

-- The param that is the whole command of the preview's test step (`{{params.test_cmd}}`) and its
-- declared value, else nil. Same rule as testParamOf (src/canvas/launchBox.ts): a command that only
-- contains a reference (`make {{params.suite}}`) is not "the test command", so it is not offered.
-- The preview lists these steps itself (`tests.editable`, in node order, whichever step `tests.node`
-- names): the first is the one offered. An older CLI without that list: the step `tests.node` names.
local function test_param(p)
  local tests = type(p.tests) == "table" and p.tests or {}
  if type(tests.editable) == "table" then
    local e = tests.editable[1]
    if type(e) == "table" and str(e.param) ~= nil and type(e.declared) == "string" then return e.param, e.declared end
    return nil
  end
  local wf = type(p.workflow_json) == "table" and p.workflow_json or {}
  if str(tests.node) == nil or type(wf.nodes) ~= "table" then return nil end
  for _, n in ipairs(wf.nodes) do
    if type(n) == "table" and n.id == tests.node and n.type == "shell" and n.role == "test" and type(n.cmd) == "string" then
      local name = trim(n.cmd):match("^{{%s*params%.([%w_]+)%s*}}$")
      local params = type(p.params) == "table" and p.params or {}
      local declared = type(params.declared) == "table" and params.declared or {}
      if name ~= nil and type(declared[name]) == "string" then return name, declared[name] end
      return nil
    end
  end
  return nil
end

-- Same rule as isNoopTestCmd (src/schema/template.ts): every line, with a trailing comment removed,
-- is blank or a `;`-separated sequence of NOOP_TOKENS (an optional trailing `;`).
local NOOP_TOKENS = { ["true"] = true, [":"] = true, ["exit 0"] = true }
local function noop_line(line)
  -- `#` starts a comment at the start of a word only (after a blank or `;`): `true#x` is one word.
  local i = 0
  while true do
    i = line:find("#", i + 1, true)
    if i == nil then break end
    if i == 1 or line:sub(i - 1, i - 1):match("[%s;]") then
      line = line:sub(1, i - 1)
      break
    end
  end
  local l = trim(line)
  if l == "" then return true end
  local parts = {}
  for part in (l .. ";"):gmatch("([^;]*);") do parts[#parts + 1] = trim(part) end
  for k, part in ipairs(parts) do
    -- Only the last part may be empty (`true;`); `;` alone or `true;;` is a shell syntax error.
    if not NOOP_TOKENS[part] and not (part == "" and k == #parts and k > 1) then return false end
  end
  return true
end

local function noop_test_cmd(s)
  s = tostring(s or "")
  if trim(s) == "(none)" then return true end
  for line in (s .. "\n"):gmatch("(.-)\n") do
    if not noop_line(line) then return false end
  end
  return true
end

-- The preview's test steps, when there is more than one (else {}): each is listed on its own
-- confirmation row, so no command hides behind the first one.
local function test_steps(p)
  local t = type(p.tests) == "table" and p.tests or {}
  local steps = type(t.nodes) == "table" and t.nodes or {}
  if #steps < 2 then return {} end
  return steps
end

local function tests_line(p)
  local t = type(p.tests) == "table" and p.tests or {}
  if t.status == "skipped" then return "tests: SKIPPED, " .. (str(t.reason) or "no test command") end
  if t.status == "planned" then
    if #test_steps(p) > 0 then return "tests: " .. (str(t.reason) or "?") .. " (listed below)" end
    return "tests: " .. (str(t.cmd) or "?")
  end
  return "tests: none (no test step)"
end

local function attach_slots(p)
  local out = {}
  for _, a in ipairs(p.attach or {}) do
    if type(a) == "table" and str(a.slot) ~= nil then out[#out + 1] = a.slot end
  end
  return out
end

local function error_messages(p)
  local out = {}
  for _, d in ipairs(p.diagnostics or {}) do
    if type(d) == "table" and d.level == "error" then out[#out + 1] = tostring(d.message) end
  end
  return out
end

-- `rex-wf panes --json`: open agent panes (never shells) in every session.
local function list_panes(repo)
  local out, err = run_cli({ "panes", "--json" }, M.config.panes_timeout, repo)
  if out == nil then return nil, err end
  local panes = decode_json(out)
  if type(panes) ~= "table" then return nil, "rex-wf panes --json printed something that is not JSON" end
  local list = {}
  for _, p in ipairs(panes) do
    if type(p) == "table" and str(p.block_id) ~= nil then list[#list + 1] = p end
  end
  return list
end

local function pane_listed(panes, block_id)
  for _, p in ipairs(panes) do
    if p.block_id == block_id then return true end
  end
  return false
end

-- Row: pane label, then "session · provider · state".
local function pane_item(id, p)
  local session = str(p.session_label) or str(p.session_id) or "?"
  local fg = str(p.foreground)
  local agent = str(p.provider) or str(p.app) or (fg and fg:match("([^/]+)$")) or "?"
  return { id = id, title = str(p.label) or p.block_id, subtitle = session .. " · " .. agent .. " · " .. (str(p.state) or "unknown") }
end

-- Ask which open pane attach slot `slot` binds to; a pane bound to another slot is not offered.
-- Returns the block id and its pane, or nil and the result the action returns. With `done` (a first
-- item that ends the picking), returns nil and nil when it is chosen or no other pane is left.
local function pick_pane(L, slot, panes, title, done)
  local taken = {}
  for s, b in pairs(L.bindings) do
    if s ~= slot then taken[b] = true end
  end
  local items, choices = {}, {}
  for _, p in ipairs(panes) do
    if not taken[p.block_id] then
      choices[#choices + 1] = p
      items[#items + 1] = pane_item(tostring(#choices), p)
    end
  end
  if done ~= nil then
    if #choices == 0 then return nil, nil end
    table.insert(items, 1, done)
  end
  if #choices == 0 then
    local other = next(taken) ~= nil and "other " or ""
    return nil, inform("rex-wf: no " .. other .. "agent panes are open for " .. slot .. ". Start an agent (claude, codex, agy) in a Rex pane, then run this again")
  end
  local id, reason = pick({ title = title, items = items })
  if id == nil then return nil, prompt_result(reason) end
  if done ~= nil and id == done.id then return nil, nil end
  local p = choices[tonumber(id)]
  if p == nil then return nil, { cancelled = true } end
  L.labels = L.labels or {}
  L.labels[p.block_id] = str(p.label)
  L.pane_sessions = L.pane_sessions or {}
  L.pane_sessions[p.block_id] = str(p.session_label) or str(p.session_id)
  return p.block_id, p
end

-- The panes named by action args: `bind` is a comma list of block ids in slot order, or of
-- slot=block entries; bind_a / bind_b name the first two slots. Returns by position, by slot name.
local function given_panes(args)
  local by_pos, by_slot = { str(args.bind_a), str(args.bind_b) }, {}
  for i, part in ipairs(split_list(str(args.bind) or "")) do
    local slot, block = part:match("^([%w_]+)=(.+)$")
    if slot ~= nil then by_slot[slot] = block else by_pos[i] = part end
  end
  return by_pos, by_slot
end

local MAX_PANELISTS = 8 -- MAX_CODERS in src/cli/new.ts

-- "Ask open agents": pick panes until the user says done; each becomes the next numbered slot
-- (panel_1, panel_2, …) and its agent is that slot's agent. Then who writes the synthesis: one of
-- them or (in a repo) a new agent. Returns nil, or a result to return.
local function pick_panelists(repo, L, in_git, ask_synthesizer)
  local panes, err = list_panes(repo)
  if panes == nil then return inform(err) end
  L.coders = {}
  local names = {}
  while #names < MAX_PANELISTS do
    local n = #names + 1
    local done = #names >= 2 and { id = "done", title = "Ask these " .. #names .. " agents", subtitle = table.concat(names, ", ") } or nil
    local block, p = pick_pane(L, "panel_" .. n, panes, "Ask open agents: pick agent " .. n, done)
    if block == nil then
      if p ~= nil then return p end
      break
    end
    L.bindings["panel_" .. n] = block
    L.coders[n] = str(p.provider) or "claude"
    names[n] = str(p.label) or block
  end
  if not ask_synthesizer then return nil end
  local items = {}
  for i, name in ipairs(names) do
    items[i] = { id = "panel_" .. i, title = name, subtitle = "this open agent; it also judges its own answer" }
  end
  if in_git then items[#items + 1] = { id = "new", title = "A new agent", subtitle = "rex-wf starts a separate one in a scratch checkout" } end
  local id, reason = pick({ title = "Who writes the synthesis?", items = items })
  if id == nil then return prompt_result(reason) end
  L.synthesizer = id
  return nil
end

-- Bind every attach slot of preview p: panes named by the action args first, the rest are picked
-- from `rex-wf panes --json` (listed once). Returns nil, or a result to return.
local function bind_slots(repo, L, p, args)
  local slots = attach_slots(p)
  local by_pos, by_slot = given_panes(args)
  for i, slot in ipairs(slots) do
    if L.bindings[slot] == nil then L.bindings[slot] = by_slot[slot] or by_pos[i] end
  end
  -- Each slot needs its own pane (the pickers never offer a taken one; scripted args could).
  local owner = {}
  for _, slot in ipairs(slots) do
    local b = L.bindings[slot]
    if b ~= nil then
      if owner[b] ~= nil then
        return refuse("rex-wf: " .. owner[b] .. " and " .. slot .. " are both bound to pane " .. b .. "; each needs its own pane")
      end
      owner[b] = slot
    end
  end
  local panes = nil
  for i, slot in ipairs(slots) do
    if L.bindings[slot] == nil then
      if panes == nil then
        local err
        panes, err = list_panes(repo)
        if panes == nil then return inform(err) end
      end
      local block, res = pick_pane(L, slot, panes, "Which open agent is " .. slot .. "? (" .. i .. " of " .. #slots .. ")")
      if block == nil then return res end
      L.bindings[slot] = block
    end
  end
  return nil
end

local sample = { id = "sample", title = "Try a sample run", subtitle = "Simulated · no agents or repo changes" }

local function open_sample(dir)
  if not rex.session or not rex.session.new_window or not rex.layout or not rex.layout.block then
    return refuse("rex-wf: opening tabs is unavailable here; run rex-wf demo in a terminal")
  end
  local w, err = rex.session.new_window({
    window_label = "rex-wf demo",
    layout = shell_layout("rex-wf demo", cli_argv({ "demo" }), dir, false),
  })
  if not w then return refuse("rex-wf: opening demo failed: " .. tostring(err)) end
  return { opened = true, block_id = w.block_ids[1], window_id = w.window_id }
end

-- The first pick: the last choice for this repo, saved workflows, presets, more templates, and
-- the sample run. Returns a launch, or nil and the result the action returns.
local function choose_source(repo, args)
  local workflows, wdir = list_workflows(repo)
  if str(args.workflow) ~= nil then
    for _, w in ipairs(workflows) do
      if w.name == args.workflow then return workflow_launch(w.name) end
    end
    return nil, refuse("rex-wf: no workflow " .. args.workflow .. " in " .. wdir)
  end
  if str(args.preset) ~= nil then
    local t = args.preset:lower()
    if t == "last" then
      local last = last_launch(repo)
      if last == nil then return nil, refuse("rex-wf: nothing has been run in " .. repo .. " yet, so there is no last choice") end
      return last
    end
    if TEMPLATE_TITLES[t] == nil then
      return nil, refuse("rex-wf: unknown preset " .. args.preset .. " (choose from " .. TEMPLATE_LIST .. ")")
    end
    return template_launch(t)
  end

  local last = last_launch(repo)
  local items = {}
  if last ~= nil then
    items[1] = { id = "last", title = "Last: " .. launch_label(last), subtitle = table.concat(launch_args(last), " ") }
  end
  for i, w in ipairs(workflows) do
    items[#items + 1] = { id = "wf" .. i, title = w.name, subtitle = "saved workflow · .rex-wf/workflows/" .. w.name .. ".json" }
  end
  for _, t in ipairs(PRESETS) do items[#items + 1] = { id = t.id, title = t.title, subtitle = t.subtitle } end
  items[#items + 1] = { id = "more", title = "More templates…", subtitle = "team, gated, race, lead" }
  items[#items + 1] = sample

  local id, reason = pick({ title = "Run a workflow in " .. repo, items = items })
  if id == nil then return nil, prompt_result(reason) end
  if id == "last" and last ~= nil then return last end
  if id == "sample" then return nil, open_sample(repo) end
  if id == "more" then
    local more = {}
    for _, t in ipairs(MORE_TEMPLATES) do more[#more + 1] = { id = t.id, title = t.title, subtitle = t.subtitle } end
    local mid, mreason = pick({ title = "More templates", items = more })
    if mid == nil then return nil, prompt_result(mreason) end
    id = mid
  end
  if TEMPLATE_TITLES[id] ~= nil then return template_launch(id) end
  local wi = tonumber(id:match("^wf(%d+)$") or "")
  if wi ~= nil and workflows[wi] ~= nil then return workflow_launch(workflows[wi].name) end
  return nil, { cancelled = true }
end

-- One confirmation row per role: who runs it and where; an open-agent slot names the pane picked
-- for it ('agent_a → Codex · pane "work"'), so the user sees where the task will be sent.
local function role_items(L, p)
  local items = {}
  local attach = {}
  for _, a in ipairs(p.attach or {}) do
    if type(a) == "table" and str(a.slot) ~= nil then attach[a.slot] = a end
  end
  for _, r in ipairs(p.roles or {}) do
    if type(r) == "table" and str(r.node) ~= nil then
      local who = (str(r.provider) and (PROVIDER_NAMES[r.provider] or r.provider)) or str(r.agent) or "?"
      local where, sub
      if r.placement == "attach" then
        local slot = str(r.slot) or r.node
        local block = L.bindings[slot] or (attach[slot] and str(attach[slot].block_id))
        if block ~= nil then
          where = "pane \"" .. ((L.labels and L.labels[block]) or block) .. "\""
          sub = L.pane_sessions and L.pane_sessions[block] and ("session " .. L.pane_sessions[block]) or nil
        else
          where = "open pane (not chosen yet)"
        end
      else
        local missing = type(p.providers) == "table" and p.providers.missing or nil
        if type(missing) == "table" and str(r.provider) ~= nil then
          for _, m in ipairs(missing) do
            if m == r.provider then who = who .. " (not installed)" end
          end
        end
        local reuse = str(r.session) and r.session:match("^reuse:(.+)$")
        if reuse ~= nil then
          -- A reusing node runs in the target's checkout and branch, in its pane (SPEC §2.5).
          where = r.placement == "worktree" and ("shares " .. reuse .. "'s worktree")
            or ((str(r.placement) or "?") .. " · shares " .. reuse .. "'s checkout")
          sub = "continues " .. reuse .. "'s session in its pane"
        else
          where = r.placement == "worktree" and "new worktree" or (str(r.placement) or "?")
          if str(r.session) ~= nil and r.session ~= "new" then where = where .. " · session " .. r.session end
        end
      end
      items[#items + 1] = { id = "role:" .. r.node, title = r.node .. " → " .. who .. " · " .. where, subtitle = sub }
    end
  end
  return items
end

local SCRIPT_STATUS = { missing = "does not exist", later = "not there yet: the run creates it", not_a_file = "not a file", unreadable = "cannot be read" }

-- The commands and web addresses that the run tells of a gate, a hold or its end: what somebody who picks Start
-- agrees to. Of env and headers only the names, which are all the preview has here.
local function hook_items(p)
  local items = {}
  local clean = function(s) return (tostring(s):gsub("[%z\1-\31\127]", " ")) end
  local list = function(xs)
    local out = {}
    for _, x in ipairs(type(xs) == "table" and xs or {}) do out[#out + 1] = clean(x) end
    return table.concat(out, ", ")
  end
  for i, h in ipairs(type(p.hooks) == "table" and p.hooks or {}) do
    if type(h) == "table" and str(h.id) ~= nil then
      local what = (h.type == "webhook" and "sends to " or "runs ") .. clean(str(h.target) or "?")
      if h.enabled == false then what = "off (" .. what .. ")" end
      local sub = { "on " .. list(h.events) }
      if str(h.label) ~= nil then table.insert(sub, 1, clean(h.label)) end
      local given = list(h.given)
      if given ~= "" then sub[#sub + 1] = (h.type == "webhook" and "headers " or "env ") .. given end
      local n = tonumber(h.max_retries) or 0
      if n > 0 then sub[#sub + 1] = "up to " .. n .. (n == 1 and " retry" or " retries") end
      items[#items + 1] = { id = "hook:" .. i, title = "hook " .. clean(h.id) .. ": " .. what, subtitle = table.concat(sub, " · ") }
    end
  end
  return items
end

-- The same sentence as in Home and the editor (src/canvas/launchBox.ts).
local ATTACH_NOTICE = "Use empty prompts. These panes will receive tasks."

-- The confirmation pick, titled with the preview's summary: Start (only when ready, with the
-- tests line), under it the notice when open panes get tasks, errors and warnings, one row per role, one per test step (when there are several),
-- one per script file and per notification hook,
-- Edit settings, Save as workflow (templates), Cancel. The notice and the role, test and diagnostic
-- rows do nothing when picked.
local function confirm_items(L, p)
  local items = {}
  if p.ok == true then
    items[1] = { id = "start", title = "Start", subtitle = tests_line(p) }
    if #attach_slots(p) > 0 then items[2] = { id = "notice", title = ATTACH_NOTICE } end
  end
  if str(p.location) ~= nil then items[#items + 1] = { id = "where", title = "Runs in " .. p.location } end
  for i, d in ipairs(p.diagnostics or {}) do
    if type(d) == "table" and d.code ~= "tests_skipped" then
      local is_error = d.level == "error"
      local fix = "fix it with Edit settings, or Cancel"
      if type(d.code) == "string" and d.code:match("^attach_") then fix = "fix it with Pick other panes, or Cancel" end
      items[#items + 1] = {
        id = "diag" .. i,
        title = (is_error and "Error: " or "Warning: ") .. tostring(d.message),
        subtitle = is_error and fix or nil,
      }
    end
  end
  for _, it in ipairs(role_items(L, p)) do items[#items + 1] = it end
  for _, s in ipairs(test_steps(p)) do
    if type(s) == "table" and str(s.node) ~= nil then
      local what = s.status == "planned" and tostring(s.cmd) or ("skipped (no-op \"" .. (tostring(s.cmd):gsub("\n", "\\n")) .. "\")")
      items[#items + 1] = { id = "test:" .. s.node, title = "test " .. s.node .. ": " .. what }
    end
  end
  -- The script files that steps run, as they are now: the run is refused if one changes before it starts.
  local digests = type(p.script_digests) == "table" and p.script_digests or {}
  local nodes = {}
  for node, ds in pairs(digests) do
    if type(node) == "string" and type(ds) == "table" then nodes[#nodes + 1] = node end
  end
  table.sort(nodes)
  for _, node in ipairs(nodes) do
    for i, d in ipairs(digests[node]) do
      if type(d) == "table" and str(d.path) ~= nil then
        local what = str(d.sha256) and ("sha256 " .. d.sha256:sub(1, 12)) or (SCRIPT_STATUS[d.status] or tostring(d.status))
        items[#items + 1] = { id = "script:" .. node .. ":" .. i, title = "script " .. node .. ": " .. d.path, subtitle = what }
      end
    end
  end
  for _, it in ipairs(hook_items(p)) do items[#items + 1] = it end
  local edits = {}
  if can_pick_provider(L, p) then edits[#edits + 1] = "agents" end
  if test_param(p) ~= nil then edits[#edits + 1] = "test command" end
  if #edits > 0 then
    local sub = "change the " .. table.concat(edits, " or the ")
    if p.ok ~= true then sub = sub .. " · " .. tests_line(p) end
    items[#items + 1] = { id = "edit", title = "Edit settings", subtitle = sub }
  end
  -- Open agents: always a way to change the panes (one may have closed or run the wrong agent).
  if #attach_slots(p) > 0 then
    items[#items + 1] = { id = "repick", title = "Pick other panes", subtitle = "choose the open agent panes again" }
  end
  if L.kind == "template" and p.workspace_kind ~= "non-git" then
    items[#items + 1] = { id = "save", title = "Save as workflow", subtitle = "write .rex-wf/workflows/<name>.json instead of starting" }
  end
  items[#items + 1] = { id = "cancel", title = "Cancel", subtitle = "start nothing, write nothing" }
  return items
end

-- Edit settings: the agent (templates) and the test command (empty = skip tests). Returns true
-- when the launch changed, false when the user backed out, or nil and a result when no one could
-- be asked.
local function edit_settings(L, p)
  local saved = agents_of(L)
  saved.params = {}
  for k, v in pairs(L.params) do saved.params[k] = v end
  local before = launch_key(L)
  local function back(reason)
    L.coders, L.roles, L.params = saved.coders, saved.roles, saved.params
    for _, f in ipairs(ROLE_SETTINGS) do L[f[2]] = saved[f[2]] end
    local r = prompt_result(reason)
    if r.failed then return nil, r end
    return false
  end

  if can_pick_provider(L, p) then
    local id, reason = pick_provider(L, p, "Which agent runs " .. workflow_name(p, L) .. "?")
    if id == nil then return back(reason) end
  end
  local param, declared = test_param(p)
  if param ~= nil then
    local current = L.params[param] or declared
    if noop_test_cmd(current) then current = "" end
    local text, reason = input_prompt({ title = "Test command (empty: skip tests)", value = current, placeholder = "e.g. pnpm test" })
    if text == nil then return back(reason) end
    text = trim(text)
    if text == trim(declared) or (text == "" and noop_test_cmd(declared)) then
      L.params[param] = nil
    else
      L.params[param] = text
    end
  end
  return launch_key(L) ~= before
end

-- The template flags that make `rex-wf new` write what preview p showed: an open-agent slot with
-- no --role follows the agent in the pane picked for it (the preview inferred it), so that agent
-- is saved as an explicit role. The pane itself (a live block id) is never saved.
local function save_flags(L, p)
  local roles = {}
  for k, v in pairs(L.roles or {}) do roles[k] = v end
  for _, r in ipairs(p.roles or {}) do
    if type(r) == "table" and r.placement == "attach" and str(r.slot) ~= nil and r.node == r.slot
      and roles[r.slot] == nil and str(r.provider) ~= nil then
      roles[r.slot] = r.provider
    end
  end
  local S = {}
  for k, v in pairs(L) do S[k] = v end
  S.roles = roles
  local out = template_flags(S)
  for _, a in ipairs(param_flags(L)) do out[#out + 1] = a end
  return out
end

-- Save as workflow: `rex-wf new <template> <flags> --out <repo>/.rex-wf/workflows/<name>.json`
-- (it refuses to overwrite). Returns the result to return, or nil to go back to the confirmation.
local function save_workflow(repo, L, p, args)
  if p.workspace_kind == "non-git" then return refuse("rex-wf: saving a workflow needs a git repository; nothing is written to " .. repo) end
  local scripted = args.confirm ~= nil
  local name = args.save_as
  if type(name) ~= "string" or name == "" then
    local text, reason = input_prompt({ title = "Save as workflow: name (.rex-wf/workflows/<name>.json)", value = L.name, placeholder = L.name })
    if text == nil then
      local r = prompt_result(reason)
      if r.failed or scripted then return r end
      return nil
    end
    name = trim(text)
  end
  local function refuse(msg)
    local r = inform(msg)
    if scripted or args.save_as ~= nil then
      r.failed = true
      return r
    end
    return nil
  end
  if #name > 64 or name:match("^[A-Za-z0-9][A-Za-z0-9_.%-]*$") == nil then
    return refuse("rex-wf: \"" .. name .. "\" is not a workflow name (letters, digits, . _ -)")
  end
  local file = repo .. "/.rex-wf/workflows/" .. name .. ".json"
  local cli = { "new", L.name }
  for _, a in ipairs(save_flags(L, p)) do cli[#cli + 1] = a end
  cli[#cli + 1] = "--out"
  cli[#cli + 1] = file
  local out, err = run_cli(cli, M.config.save_timeout, repo)
  if out == nil then return refuse(err) end
  local r = inform("rex-wf: saved " .. file .. " (run it with Workflow: Run… or rex-wf run " .. name .. ")")
  r.saved = file
  r.workflow = name
  return r
end

-- Start: re-check the bound panes (re-pick any that is gone), then open the launcher window and
-- switch to the run's session once the engine has made it. After a re-pick nothing starts: returns
-- nil and the new preview, which the user confirms like any other (as Home and the editor do).
local function launch(ctx, repo, L, p, input)
  local cfg = M.config
  if next(L.bindings) ~= nil then
    local panes, err = list_panes(repo)
    if panes == nil then return inform(err) end
    local repicked = false
    for _, slot in ipairs(attach_slots(p)) do
      local b = L.bindings[slot]
      if b ~= nil and not pane_listed(panes, b) then
        local label = (L.labels and L.labels[b]) or b
        local block, res = pick_pane(L, slot, panes, "Pane \"" .. label .. "\" for " .. slot .. " is gone or has no agent; pick another")
        if block == nil then return res end
        L.bindings[slot] = block
        repicked = true
      end
    end
    -- A new pane changes the plan (and can change the slot's agent; so can anything else edited
    -- since the confirmation): preview again and have the user confirm that, never the old plan.
    if repicked then
      local again, perr = run_preview(repo, L)
      if again == nil then return inform(perr) end
      if again.ok ~= true then
        return refuse("rex-wf: not starting " .. workflow_name(again, L) .. ": " .. table.concat(error_messages(again), "; "))
      end
      return nil, again
    end
  end

  local name = workflow_name(p, L)
  local run_id = new_run_id(name)
  local args = launch_args(L)
  local run_args = { "run" }
  for _, a in ipairs(args) do run_args[#run_args + 1] = a end
  -- Pin the run to the preview the user confirmed: `rex-wf run` refuses (and starts nothing) if the
  -- plan changed since (an edited workflow, agents, base commit). An older rex-wf has no plan_sha.
  if str(p.plan_sha) ~= nil then run_args[#run_args + 1] = "--expect-plan=" .. p.plan_sha end
  run_args[#run_args + 1] = "--run-id=" .. run_id
  run_args[#run_args + 1] = "--input=" .. input
  local cmd = cli_argv(run_args)
  local w, err = rex.session.new_window({
    window_label = "rex-wf run",
    layout = shell_layout("rex-wf run " .. run_id, launcher_argv(table.remove(cmd, 1), cmd), repo, false),
  })
  if w == nil then fail("opening the run pane failed: " .. tostring(err)) end

  local session_id = wait_for_session(run_id, cfg.switch_wait)
  -- Only an app (palette or key) can switch sessions: a scripted `rex do` (origin "api") is a CLI
  -- client, and the queued session.select would fail the whole action after the run started.
  if session_id ~= nil and session_id ~= ctx.session_id and (ctx.origin == "palette" or ctx.origin == "key") then
    pcall(rex.client and rex.client.queue, "session.select", { session_id = session_id })
  end
  return {
    run_id = run_id,
    workflow = name,
    source = L.spec,
    args = args,
    summary = p.summary,
    repo = repo,
    block_id = w.block_ids[1],
    rex_session = session_id,
  }
end

-- workflow_run. Every prompt can be answered by an action arg (cwd, workflow, preset (or "last"), coders,
-- test_cmd, input, confirm, save_as, attach, synthesizer, bind, bind_a, bind_b), for scripts and the e2e tests.
local function start_run(ctx, args)
  cfg_or_fail()
  ctx = ctx or {}
  args = args or {}
  -- Before any lookup: the invoking pane's folder and repo would be on another machine.
  local remote = remote_refusal(ctx)
  if remote ~= nil then return remote end
  local dir = invoking_dir(ctx, args)
  -- Rex can expose exec as a callable table.
  if not rex.exec then
    return refuse("rex-wf: this Rex version lacks rex.exec; run rex-wf in a terminal")
  end
  if dir == nil then
    return inform("rex-wf: run this from a pane inside your repo (its folder is unknown), or pass cwd")
  end
  local repo = repo_root(dir)
  local in_git = repo ~= nil
  local L, res
  if not in_git then
    -- Outside Git only open agents can be asked: they need no checkout and nothing is written here.
    repo = real_dir(dir)
    if args.workflow == nil and args.preset == nil then
      local msg = "rex-wf: " .. dir .. " is not inside a git repository; here you can ask agents that are already open"
      local last = last_launch(repo)
      local items = {
        { id = "panel", title = "Ask open agents", subtitle = "agents open in Rex answer; one of them writes the report" },
        { id = "discuss", title = "Discuss between open agents", subtitle = "two agents open in Rex talk it through; no managed merge" },
        sample,
      }
      if last ~= nil then table.insert(items, 1, { id = "last", title = "Last: " .. launch_label(last), subtitle = table.concat(launch_args(last), " ") }) end
      local id, reason = pick({ title = msg, items = items })
      if id == "sample" then return open_sample(dir) end
      if id == nil then
        local result = prompt_result(reason)
        result.message = msg
        return result
      end
      L = id == "last" and last or template_launch(id)
    end
  end
  if L == nil then
    L, res = choose_source(repo, args)
    if L == nil then return res end
  end

  if L.kind == "template" and (L.name == "discuss" or L.name == "panel") and not L.from_last then
    local mode = args.attach or (not in_git and "open") or nil
    -- A scripted panel that names no panes starts new agents, as it did before panels could attach.
    if mode == nil and L.name == "panel" and args.bind == nil and (args.coders ~= nil or args.confirm ~= nil) then mode = "new" end
    if mode == nil then
      local two = L.name == "discuss"
      local id, reason = pick({
        title = TEMPLATE_TITLES[L.name] .. ": which agents?",
        items = {
          { id = "open", title = two and "Use open agents" or "Ask open agents", subtitle = two and "two agents already running in Rex panes talk it through" or "pick the agents already running in Rex panes" },
          { id = "new", title = "Start new agents", subtitle = two and "rex-wf opens two new agent panes" or "rex-wf opens a new pane per agent" },
        },
      })
      if id == nil then return prompt_result(reason) end
      mode = id
    end
    if mode ~= "open" and mode ~= "new" then return refuse("rex-wf: attach must be open or new, not " .. tostring(mode)) end
    L.attach = mode == "open"
  end
  local was
  if str(args.coders) ~= nil then
    if L.kind ~= "template" then return refuse("rex-wf: coders applies to templates only; " .. L.name .. " is a saved workflow") end
    was = agents_of(L)
    L.coders = split_list(args.coders)
    keep_role_settings(L, was)
  end
  if str(args.synthesizer) ~= nil then L.synthesizer = args.synthesizer end
  if L.kind == "template" and L.name == "panel" and L.attach and not L.from_last and str(args.coders) == nil then
    -- One slot per pane: named by the args, or picked here before there is anything to preview.
    local by_pos, by_slot = given_panes(args)
    for i, block in pairs(by_pos) do L.bindings["panel_" .. i] = block end
    for slot, block in pairs(by_slot) do L.bindings[slot] = block end
    if next(L.bindings) == nil then
      local pres = pick_panelists(repo, L, in_git, L.synthesizer == nil)
      if pres ~= nil then return pres end
    end
  end
  if type(args.test_cmd) == "string" then L.params.test_cmd = args.test_cmd end

  local p, perr = run_preview(repo, L)
  if p == nil then return inform(perr) end
  if was ~= nil then
    -- Now it is known what is installed, and with that who does the roles that have no agent of their own.
    local before = launch_key(L)
    keep_role_settings(L, was, installed_providers(p))
    if launch_key(L) ~= before then
      p, perr = run_preview(repo, L)
      if p == nil then return inform(perr) end
    end
  end
  if L.kind == "template" and L.coders == nil and L.roles == nil then L.default_mix = provider_mix(p) end
  local previewed = launch_key(L)

  if L.kind == "template" and not L.attach and not L.from_last and str(args.coders) == nil and #installed_providers(p) > 1 then
    local id, reason = pick_provider(L, p, "Which agent runs " .. workflow_name(p, L) .. "?")
    if id == nil then return prompt_result(reason) end
  end
  local bres = bind_slots(repo, L, p, args)
  if bres ~= nil then return bres end
  if launch_key(L) ~= previewed then
    p, perr = run_preview(repo, L)
    if p == nil then return inform(perr) end
  end

  local input = args.input
  if type(input) ~= "string" then
    local text, reason = input_prompt({ title = "Task for " .. workflow_name(p, L), placeholder = "What should the agents do?" })
    if text == nil then return prompt_result(reason) end
    input = text
  end

  local scripted = args.confirm
  if scripted ~= nil and scripted ~= "start" and scripted ~= "save" and scripted ~= "cancel" then
    return refuse("rex-wf: confirm must be start, save or cancel, not " .. tostring(scripted))
  end
  -- Each round is one pick and at most one preview exec (after Edit settings).
  for _ = 1, 50 do
    local choice = scripted
    if choice == nil then
      local id, reason = pick({ title = str(p.summary) or workflow_name(p, L), items = confirm_items(L, p) })
      if id == nil then return prompt_result(reason) end
      choice = id
    end
    if choice == "cancel" then return { cancelled = true } end
    if choice == "start" then
      if p.ok ~= true then
        return refuse("rex-wf: not starting " .. workflow_name(p, L) .. ": " .. table.concat(error_messages(p), "; "))
      end
      local r, again = launch(ctx, repo, L, p, input)
      if r ~= nil then return r end
      p = again -- a pane was re-picked: confirm the new plan
    elseif choice == "save" then
      if L.kind ~= "template" then return refuse("rex-wf: " .. L.name .. " is already a saved workflow") end
      local r = save_workflow(repo, L, p, args)
      if r ~= nil then return r end
      if scripted ~= nil then return { cancelled = true } end
    elseif choice == "edit" then
      local changed, r = edit_settings(L, p)
      if changed == nil then return r end
      if changed then
        p, perr = run_preview(repo, L)
        if p == nil then return inform(perr) end
      end
    elseif choice == "repick" then
      local before = { L.bindings, L.labels, L.pane_sessions }
      L.bindings, L.labels, L.pane_sessions = {}, {}, {}
      local r = bind_slots(repo, L, p, {})
      if r ~= nil then
        if r.failed then return r end
        -- Backed out of the picker: keep the panes and show the confirmation again.
        L.bindings, L.labels, L.pane_sessions = before[1], before[2], before[3]
      else
        p, perr = run_preview(repo, L)
        if p == nil then return inform(perr) end
      end
    end
    -- The notice, a role, error or warning row: show the confirmation again.
  end
  return { cancelled = true }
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
    description = "Pick a saved workflow or a template (Solo, Pair, Discuss, Panel…) for this pane's repo, check the preview, type the task, and start it.",
    keywords = "rex-wf workflow run start launch task template solo pair discuss panel preview",
    args = {
      ["cwd"] = "string?",
      ["workflow"] = "string?",
      ["preset"] = "string?",
      ["coders"] = "string?",
      ["test_cmd"] = "string?",
      ["input"] = "string?",
      ["confirm"] = "string?",
      ["save_as"] = "string?",
      ["attach"] = "string?",
      ["synthesizer"] = "string?",
      ["bind"] = "string?",
      ["bind_a"] = "string?",
      ["bind_b"] = "string?",
    },
    run = start_run,
  },
  {
    name = "workflow_gates",
    title = "Workflow: Go to Pending Gate…",
    description = "Jump to the canvas of a gate that is waiting on you. Decide it there with a key; this never decides.",
    keywords = "rex-wf workflow gate approve review pending decision",
    run = function(ctx) return pick_attention(ctx, true) end,
  },
  {
    name = "workflow_needs_you",
    title = "Workflow: Needs You…",
    description = "Pick a blocked node or pending gate across runs and select its exact iteration in the canvas.",
    keywords = "rex-wf workflow inbox needs you blocked gate",
    run = function(ctx) return pick_attention(ctx, false) end,
  },
  {
    name = "workflow_focus_blocked",
    title = "Workflow: Focus Next Pane That Needs You",
    description = "Focus the next blocked or quiet agent pane, or the canvas of a pending gate. Repeat to cycle.",
    keywords = "rex-wf workflow blocked quiet needs attention focus agent",
    run = focus_blocked,
  },
  {
    name = "workflow_return_canvas",
    title = "Workflow: Return to canvas",
    description = "Go back to the rex-wf canvas that opened this agent pane, as you left it.",
    keywords = "rex-wf workflow back return canvas graph",
    run = return_canvas,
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

  if not rex.bind then return M end -- palette only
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
  launch_args = launch_args,
  launcher_argv = launcher_argv,
  launch_label = launch_label,
  last_launch = last_launch,
  apply_provider = apply_provider,
  keep_role_settings = keep_role_settings,
  save_flags = save_flags,
  noop_test_cmd = noop_test_cmd,
  LAUNCH_SCRIPT = LAUNCH_SCRIPT,
}

return M
