-- Loaded on the Rex host that has the paired VM Bridge CLI.
local function command(...)
  return { __PROGRAM__, ... }
end

-- Only a dormant pane can be restored. In particular, never replay a launch or a VM operation.
rex.set("resume.trust.vmbridge", {
  command = { __PROGRAM__, "rex", "restore", {"agent", "shell"}, rex.match.name, rex.match.name, rex.match.id },
})

local function action(name, title, run)
  rex.action{
    name = "vmbridge_" .. name, title = "VM Bridge: " .. title, category = "VM Bridge",
    run = function(ctx)
      if ctx.server then error("Run VM Bridge in a local Rex session.") end
      return run(ctx)
    end,
  }
end

local function directory(ctx)
  local info = assert(rex.block.call("com.superlogical.terminal", "process", {block_id = ctx.block_id}))
  local cwd = (info.foreground or info.child or {}).cwd
  return assert(cwd, "Open a terminal in a Git repository first.")
end

local function read(cwd, ...)
  local result = assert(rex.exec(command(...), {cwd = cwd, timeout = 10}))
  if not result.ok then error(result.stderr) end
  return assert(rex.json.decode(result.stdout))
end

local function open(label, cwd, args, keep)
  return assert(rex.session.new_window{
    layout = rex.layout.block{
      label = label, flavor = "com.superlogical.terminal.shell",
      options = {command = args, cwd = cwd, exit = {on_completion = not keep}},
    },
  })
end

local function machines(title, create)
  local vms = read(nil, "ls", "--json")
  local items = {}
  for i, vm in ipairs(vms) do
    local projects = {}
    for _, repo in ipairs(vm.projects) do table.insert(projects, repo.title) end
    table.insert(items, {
      id = tostring(i), title = vm.name, icon = "server", detail = vm.state,
      subtitle = vm.providerLabel .. " · " .. vm.sizeLabel .. "  " .. table.concat(projects, ", "),
    })
  end
  if create then table.insert(items, {id = "new", title = "New VM…"}) end
  if #items == 0 then error("No VMs. Use VM Bridge: Manage VMs to create one.") end
  local id = rex.ui.pick{title = title, items = items}
  if id == "new" then
    if rex.ui.pick{title = "Start a billable VM with your default provider?", items = {"Cancel", "Create VM"}} == "Create VM" then
      open("New VM", nil, command("new"), true)
    end
  elseif id then
    return vms[tonumber(id)]
  end
end

local function shell(vm)
  return open(vm.name, nil, command("rex", "shell", vm.id))
end

action("shell", "Open VM shell", function()
  local vm = machines("Open a shell")
  if vm then return shell(vm) end
end)

action("vms", "Manage VMs", function()
  local vm = machines("VMs", true)
  if not vm then return end
  local items = {"Open shell"}
  if vm.state == "sleeping" then
    table.insert(items, "Wake")
  else
    table.insert(items, "Forward port")
    table.insert(items, "Sleep")
  end
  local choice = rex.ui.pick{title = vm.name, items = items}
  if choice == "Open shell" then return shell(vm) end
  if choice == "Forward port" then
    local port = rex.ui.input{title = "Forward port", placeholder = "5173 or 5174:5173"}
    if not port then return end
    if not port:match("^%d+$") and not port:match("^%d+:%d+$") then error("Enter a port or local:remote.") end
    return open(vm.name .. " · " .. port, nil, command("port", port, vm.id), true)
  end
  if choice == "Sleep" or choice == "Wake" then
    return open(choice .. " " .. vm.name, nil, command(choice:lower(), vm.id), true)
  end
end)

action("start", "Start agent", function(ctx)
  local cwd = directory(ctx)
  local agent = rex.ui.pick{title = "Start in " .. cwd, items = {__AGENTS__}}
  if agent then return open(agent, cwd, command("rex", "start", agent)) end
end)

action("resume", "Resume session", function(ctx)
  local cwd = directory(ctx)
  local list = read(cwd, "resume", "--json")
  local items = {}
  for _, w in ipairs(list.worktrees) do
    local pr = w.pullRequest and ("  #" .. w.pullRequest.number) or ""
    table.insert(items, {
      id = w.name, title = w.branch .. pr, subtitle = w.agent .. " · " .. w.vm,
      detail = w.asleep and "Asleep" or w.state, icon = "branch",
    })
  end
  if #items == 0 then error("No sessions here. Use VM Bridge: Start agent first.") end
  local name = rex.ui.pick{title = "Resume in " .. list.project, items = items}
  if not name then return end
  local label = list.project .. " · " .. name
  for _, block in ipairs(assert(rex.session.list_blocks{}).blocks) do
    if block.creator_name == "com.superlogical.terminal" and block.placement == "placed" then
      local result = rex.block.call("com.superlogical.terminal", "program_resume_records", {block_id = block.block_id})
      for _, record in ipairs(result and result.records or {}) do
        local argv = record.command or {}
        if record.trusted and record.rule == "vmbridge" and record.cwd == cwd
          and argv[#argv - 3] == "agent" and argv[#argv - 2] == name then
          return assert(rex.session.focus_block{block_id = block.block_id})
        end
      end
    end
  end
  return open(label, cwd, command("rex", "resume", name))
end)
