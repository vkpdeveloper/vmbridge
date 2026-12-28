# Capy

[Capy](https://capy.ai) can run its cloud threads in VMs at your own provider, through VM Bridge. You connect it once.
After that everything happens in Capy: start a thread there, and VM Bridge makes a VM for it. When Capy puts the
thread's sandbox to sleep, wakes it or deletes it, VM Bridge does the same with the VM.

## Connect

You need a paid Capy plan, since Capy's docks need one, and Instabox, Daytona, boxd or Agent37 added in VM Bridge.

1. In Capy, open the [dock settings](https://capy.ai/settings/org/docks), add a dock and copy its token. Skip the
   commands Capy shows: VM Bridge installs and runs Capy's connector itself.
2. In the VM Bridge dashboard, open **Accounts**, **Capy**, pick the provider, paste the token and click
   **Connect**.
3. In Capy, choose the dock for your threads.

## Many threads at once

Each thread gets a VM of its own, whatever its project, and they run side by side at the provider you picked.
To limit how many are awake at once, open the dock's menu in Capy, then **Policy and sandboxes**, **Capacity and
features**, and set **Max sandboxes**.

## Sleep

Capy puts a sandbox to sleep about 5 minutes after its thread stops working, and the next message wakes it with its
files. A command the agent still waits for, an open terminal, desktop or preview tab, or **Keep awake** in Capy keeps it
up. A dev server left running does not. Capy deletes a sandbox that has slept for 14 days.

## Where you see them

Capy's VMs are marked "Managed by Capy" on the canvas, in the VM list, in the macOS app and in `vmbridge ls`. The
dashboard and the macOS app also show the ID of the dock each came through. Capy does not tell
VM Bridge the dock's name, the project or the thread, so a VM is named after the end of its sandbox ID.

On the canvas Capy has a card of its own next to your devices. Its line, and the lines of the VMs it uses, are lit while
they run, and light moves along them when Capy starts, checks, sleeps or deletes one. Logs lists each of those requests.

## What to know

- **Providers**: Instabox, Daytona, boxd and Agent37, one at a time. Changing it is for new threads, and the ones you have stay
  where they are.
- **Daytona**: accounts start with 10 GiB of memory in all, which is room for one 8 GB sandbox at a time.
- **Agent37**: Capy's VMs are its `vm` type, in the US too, since the default type cannot run Docker. CPU and memory cost
  2.5 times as much as for your other VMs there, and each has a 20 GB disk or larger (12 GB with 2 vCPU).
  VMs that are awake share 32 GB of memory until your first top-up there, then 40 GB. A sandbox that does not fit fails to
  start.
- **Keep VM Bridge running**: while it is off, Capy cannot start, wake or delete a sandbox. Those that run go on for a
  while, but the provider can put them to sleep, after 30 minutes on Instabox and an hour on the others.
- **Size**: the one Capy asks for, or the next larger one the provider has. If your plan does not offer it, the largest
  one it does.
- **The first sandbox is slow**: Capy's image is a 1.7 GB download. VM Bridge then saves a snapshot with it for each
  size, so later ones start sooner. That needs room for one more VM for a few minutes, and the snapshot takes storage at
  your provider.
- **Instabox's free plan** has room for one machine, asleep or not. A Capy sandbox takes it, so VM Bridge cannot make
  other VMs there, and no snapshot is saved.
- **Separate from your other VMs**: Capy's sandboxes show beside your VMs, but only Capy puts them to sleep or deletes
  them. Your GitHub token, agent sign-ins, environment variables and skills in VM Bridge do not go to them. Their cost
  counts toward **Usage** and your budget.
- **Port previews**: Capy does not offer them for sandboxes on your own dock.
- **New token**: Capy ends every sandbox of the old one. VM Bridge puts their VMs to sleep, and Capy deletes them
  about 14 days later.
- **Disconnect** deletes every Capy sandbox with its files, so push your work first.
- **Where it runs**: anywhere VM Bridge runs on macOS or Linux, but not on Cloudflare Workers, which cannot run Capy's
  connector, or on Linux without glibc, such as Alpine. It needs `curl` and `tar`.
