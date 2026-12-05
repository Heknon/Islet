# CLI reference

<!-- Generated from the CLI's command definitions (apps/cli/src/registry.ts) by `bun run generate`. Do not edit: change the command instead. -->

Every command of the `islet` binary (version 0.1.0), in the order `islet help` lists them. Each
block is what `islet <command> --help` prints. Every command takes `--json`, which prints the API's own
object and nothing else on stdout.

Exit codes: 0 success, 1 failure, 2 usage error, 3 not found, 4 not allowed (permission, policy or plan), 5
the broker or a provider cannot be reached. `islet run` exits with its command's own code.

## Environments

### islet new

```text
usage: islet new [<name>] [options]

Create an environment and wait until it is ready. Without a name, Islet picks
one (brisk-otter). Names are lower case letters, digits and hyphens.

  --template <name>       the template to start from (islet template list)
  --repo <url>            a repository to clone into the workspace
  --ref <ref>             the branch, tag or commit of --repo
  --no-repo-config        ignore the repository's own devcontainer.json
  --file <path>           a devcontainer.json (JSONC) layered over the template
  --image <image>         the image, over the template's
  --cpus <n>              at least this many CPUs
  --memory <size>         at least this much memory, e.g. 8gb
  --disk <size>           at least this much disk, e.g. 20gb
  --arch <arch>           amd64 or arm64
  --region <region>       a region: eu, us, asia, or narrower (eu-de)
  --capacity <kind>       on-demand, spot or spot-with-fallback
  --provider <name>       where it runs (islet provider list)
  --runtime <name@range>  a runtime to start, e.g. t3-server (repeatable);
                          without one, the template's or the agent CLIs;
                          --runtime control: nothing but islet shell and run
  --label <key=value>     a label (repeatable)
  --no-wait               return once Islet has accepted it
  --timeout <seconds>     how long to wait until it is ready (default 600)
  --json                  print the environment as JSON

Before it creates, it prints what it is estimated to cost an hour there;
islet spec shows that for each provider without creating anything.
```

### islet list

Your environments (--all: also deleted ones).

```text
usage: islet list [--all] [options]

Your environments and your orgs', newest first.

  --all                 also those shared with you (as owner/name), and the
                        deleted ones a snapshot can bring back
  --state <s,...>       only these states (ready, paused, failed, ...)
  --template <name>     only those made from this template
  --provider <name>     only those on this provider
  --label <key=value>   only those with this label (repeatable)
  --search <text>       a part of the name, the envId, a label or template
  --everyone            everyone's environments (admins)
  --sort storage        largest snapshot storage first (islet storage)
  --json                print the API's { items }; with --all, also its
                        { resumable } entries (environment, latest snapshot)
```

### islet status

State, pause level, problem and events.

```text
usage: islet status [<env>] [--watch] [--json]

Show an environment: its state, pause level, size, problem and recent events.

  -f, --watch   keep printing each change until it is deleted (Ctrl-C stops)
  --json        print the environment as JSON (with --watch, one per line)
```

### islet pause

Pause it; islet resume brings it back.

```text
usage: islet pause [<env>] [--level <level>] [options]

Pause an environment. Each level keeps a different amount, and costs a
different amount while paused; islet status shows the levels it has. Archive
is charged on its snapshot's real size, which can be less than the disk the
estimate prices.

  --level <level>       suspend, stop, park or archive (default: the
                        provider's, or your policy's)
  --no-wait             return once the pause has started
  --timeout <seconds>   how long to wait (default 600)
  --json                print the environment as JSON
```

### islet resume

Resume a paused or deleted environment.

```text
usage: islet resume [<env>] [options]

Bring back a paused environment, at any pause level, or a deleted one from its
latest snapshot (islet list --all shows those).

  --no-wait             return once the resume has started
  --timeout <seconds>   how long to wait until it is ready (default 600)
  --json                print the environment as JSON
```

### islet rename

Rename it; links keep working.

```text
usage: islet rename <env> <new-name> [--json]

Rename an environment. Its envId stays the same, so links keep working.
```

### islet delete

Delete it, after showing what goes.

```text
usage: islet delete [<env>] [options]

Delete an environment. It shows what goes and asks you to type the name.
Its named snapshots go with it unless you keep them; automatic snapshots
stay for a while either way, so islet resume can bring it back.

  --keep-disk        keep its disk on the provider
  --keep-snapshots   keep its named snapshots (islet snapshot list)
  -y, --yes          do not ask (needed without a terminal)
  --json             print the deleted environment as JSON
```

### islet fork

```text
usage: islet fork [<env>] <new-name> [options]

A new environment with the same files and agent history as <env>, to try
something without touching it. Islet copies the whole disk where the
provider can; elsewhere it copies the repository's files, uncommitted work
included, and agent history, and says so before it starts. Running programs
are not copied: the new environment starts its own.

A fork of an org's environment is that org's, as its source is, and says so
before it starts: an org's data stays in the org. --personal makes it yours
instead, which needs the org's admin role.

  --from <snapshot>     fork from one of its snapshots instead of how it is now
  --personal            make a fork of an org's environment your own
  --provider <name>     put the fork on another provider (copies its files, not
                        the disk: a disk cannot cross providers)
  --region <region>     put the fork in another region (likewise)
  --no-wait             return once the fork has started
  --timeout <seconds>   how long to wait until it is ready (default 600)
  --json                print the result as JSON
```

### islet move

Move to another provider, keeping its envId.

```text
usage: islet move [<env>] --provider <name> [--region <region>] [options]

Move an environment to another provider: it keeps its envId,
name, shares, exposed ports, networks and identity subject. Islet takes a
light snapshot (the repository's files, uncommitted work included, and agent
history), starts the environment from it on the target, and deletes it from
the source once the target is ready. If the target fails, it stays where it
was, as it was. Running programs and anything outside the workspace and the
declared state paths are not carried; --dry-run says what will be.

  --provider <name>     the provider to move it to (required)
  --region <region>     a region there
  --dry-run             say what would happen, without moving
  -y, --yes             do not ask (needed without a terminal)
  --timeout <seconds>   how long to wait until it is ready (default 900)
  --json                print the result as JSON
```

## Work inside

### islet open

Open T3 Code or another web runtime.

```text
usage: islet open [<env>] [<runtime>] [--print] [--json]

Open a runtime of the environment in your browser: T3 Code, code-server or
another web runtime. Without <runtime>, the first one it has.

  --print   print the URL only; it carries a short-lived token
  --json    print the endpoint as JSON (with its token)
```

### islet shell

A login shell in the environment; reconnects on its own.

```text
usage: islet shell [<env>]

Open a login shell in the environment, as its user, in the workspace. Job
control and Ctrl-C work as in a local terminal. If the connection drops (a
laptop sleeps, a network changes), it reconnects to the same shell on its own
and shows what you missed, for up to 10 minutes. Leave with exit or Ctrl-D.

To run one command without a terminal: islet run <env> -- <command…>
```

### islet run

Run one command and exit with its code.

```text
usage: islet run [<env>] [options] -- <command…>

Run one command in the environment, as its user, and exit with the command's
own exit code. Output streams as it comes, stdout and stderr apart. Input
piped in reaches the command; Ctrl-C sends it SIGINT (twice: hang up, leave).

  --cwd <dir>        where it runs: absolute, or from the workspace (default)
  --env NAME=value   a variable for the command; repeat for more
  --timeout <time>   stop it after 90 (seconds), 90s, 10m or 2h; says so
  --json             each output chunk and the exit as JSON lines, as the
                     API's POST :run gives them

Example: islet run my-app -- npm test
```

### islet ssh

SSH through the gateway; ssh setup <env> for VS Code and Cursor.

```text
usage: islet ssh [<env>] [--port <n>] [-- <ssh arguments…>]
       islet ssh setup [<env>] [--key <public key>] [--config <file>] [--json]

SSH into the environment's sshd through Islet's gateway, so nothing else
needs to be reachable. A provider's own ssh address is used directly when this
machine can reach it.

  setup            add a Host entry for <env> to ~/.ssh/config, for ssh, scp,
                   VS Code and Cursor Remote-SSH, and install your public key
                   in the environment
  --key <file>     the public key to install (default ~/.ssh/id_ed25519.pub,
                   id_ecdsa.pub or id_rsa.pub)
  --config <file>  the ssh config file to write (default ~/.ssh/config)
  --port <n>       the sshd port inside it (default 2222, the sshd runtime's)

The environment needs an sshd: the sshd runtime, or one of its own on --port.
```

## Ports

### islet port preview

A preview URL; --link shares it for a while. Part of `islet port`: preview URLs and forwarded ports.

```text
usage: islet port preview [<env>] <port> [--link <time> | --private] [--json]

Expose a port of the environment and print its preview URL, served through
Islet's gateway. Only people who may connect to the environment can open it;
a browser without access is sent to sign in first.

  --link <time>  also make a share link that lets anyone with it in, for
                 that long: 30m, 2h or 1d (the operator's policy caps it)
  --private      make a port that has share links private again: its links
                 stop working

Without either, a port already exposed stays as it is. The app must listen
on 127.0.0.1 or 0.0.0.0 inside.

Example: islet port preview my-app 3000
```

### islet port forward

Tunnel a port to localhost, nothing public. Part of `islet port`: preview URLs and forwarded ports.

```text
usage: islet port forward [<env>] <port> [--local-port <n>]

Listen on localhost on this machine and carry each connection to <port>
inside the environment, through the gateway. Nothing is made public. Runs
until Ctrl-C.

  --local-port <n>  the port to listen on here (default: the same number)

Example: islet port forward my-app 5432 --local-port 15432
```

### islet port list

The environment's exposed ports and their URLs. Part of `islet port`: preview URLs and forwarded ports.

```text
usage: islet port list [<env>] [--json]

The environment's exposed ports: who may open each preview, its share links
and its URL.
```

### islet port close

Stop exposing a port and revoke its links. Part of `islet port`: preview URLs and forwarded ports.

```text
usage: islet port close [<env>] <port> [--json]

Stop exposing a port: its preview stops answering and its share links are
revoked. What runs on the port inside the environment keeps running.
```

## Networks

### islet network create

Part of `islet network`: environment networks across providers.

```text
usage: islet network create <name> [--org <slug>] [--json]

Make an environment network: its members, on any providers, reach each other
by name (<env>.<network>.islet), only on the ports each one exposes.

  --org <slug>   make it the org's (needs the org's admin role); only the
                 org's environments may join it
```

### islet network list

Part of `islet network`: environment networks across providers.

```text
usage: islet network list [--json]

The networks you can see: yours, your orgs', and those your environments are in.
```

### islet network delete

Part of `islet network`: environment networks across providers.

```text
usage: islet network delete <network> [-y] [--json]

Delete a network. Its members stop reaching each other by name; the
environments themselves are not touched.

  -y, --yes   do not ask (needed without a terminal)
```

### islet network add

Part of `islet network`: environment networks across providers.

```text
usage: islet network add <network> <env> [--json]

Put an environment in a network. It needs the admin role on the environment
(owner/name for someone else's). Its peers can reach it by name within a few
seconds, on the ports it exposes (islet network expose).
```

### islet network remove

Part of `islet network`: environment networks across providers.

```text
usage: islet network remove <network> <env> [-y] [--json]

Take an environment out of a network. Relayed connections to and from it end
at once; its peers forget its name within a few seconds.

  -y, --yes   do not ask (needed without a terminal)
```

### islet network expose

Let its network peers reach a port. Part of `islet network`: environment networks across providers.

```text
usage: islet network expose [<env>] <port> [--network <network>] [--json]

Let the other members of one of the environment's networks reach <port> on
it, by its name. Members of its other networks cannot: a port is exposed to
one network at a time. --network may be left out when the environment is in
one network only. Nothing is made public: only members can reach it, and
only exposed ports.
```

### islet network unexpose

Stop letting peers reach a port. Part of `islet network`: environment networks across providers.

```text
usage: islet network unexpose [<env>] <port> [--network <network>] [--json]

Stop letting the members of <network> (without --network: of every network)
reach <port>. New connections are refused, and open ones are cut.
```

### islet network status

Members, names, and each pair's path. Part of `islet network`: environment networks across providers.

```text
usage: islet network status <network> [--json]

A network's members (their names inside it, exposed ports, provider, and
whether each has joined), and each pair that has talked: its path, direct
over a private network both providers share or relayed through Islet's
gateway, and the round trip it measured.
```

## Snapshots

### islet snapshot save

Save a named snapshot, kept until you delete it. Part of `islet snapshot`: named snapshots of an environment.

```text
usage: islet snapshot save [<env>] <name> [--disk] [--json]

Save a named snapshot of an environment, kept until you delete it. A light
snapshot (the default) keeps the repository's files, uncommitted work
included, and agent history; it works on every provider. --disk keeps the
whole disk, where the provider can (islet provider list says which can).
A disk snapshot of a running environment is taken as the disk is, like
pulling the plug: what programs had not written yet is not in it. Pause
the environment first for a clean one.

  --disk   a snapshot of the whole disk
  --json   print the snapshot as JSON
```

### islet snapshot list

An environment's snapshots. Part of `islet snapshot`: named snapshots of an environment.

```text
usage: islet snapshot list [<env>] [--json]

The snapshots of an environment, newest first: the ones you saved by name,
and the automatic ones taken when it pauses and, when policy sets it, on a
schedule. Named ones are kept until you delete them.
```

### islet snapshot restore

Put it back to one of its snapshots. Part of `islet snapshot`: named snapshots of an environment.

```text
usage: islet snapshot restore [<env>] <snapshot> [options]

Put an environment back the way it was in one of its snapshots (a name or an
id from islet snapshot list). What it has now is replaced: it asks you to
type the environment's name first.

  --no-wait             return once the restore has started
  --timeout <seconds>   how long to wait until it is ready (default 600)
  -y, --yes             do not ask (needed without a terminal)
  --json                print the environment as JSON
```

### islet snapshot delete

Delete one of its snapshots. Part of `islet snapshot`: named snapshots of an environment.

```text
usage: islet snapshot delete [<env>] <snapshot> [--forget] [-y] [--json]

Delete one of an environment's snapshots, by name or id. It asks you to type
the snapshot's name first.

  --forget    only forget it, without reaching its store: for one whose store
              no longer works (a bucket whose keys stopped working). Its
              archive is not deleted and may remain in that store.
  -y, --yes   do not ask (needed without a terminal)
  --json      print what was deleted as JSON
```

## Sharing

### islet share add

Share an environment at a role. Part of `islet share`: who else may use an environment.

```text
usage: islet share add <env> <user> --role viewer|user|admin [--json]

Share an environment with someone who has signed in here, or with every
member of an org (org:<slug>). Sharing again changes the role.

  --role viewer   see its status and events
  --role user     also shell, run, ssh, ports, and open its runtimes
  --role admin    also pause, resume, snapshots, share (up to user), delete

The broker's notes, printed after sharing, say what the role lets them do.
```

### islet share list

Part of `islet share`: who else may use an environment.

```text
usage: islet share list [<env>] [--json]

Who an environment is shared with, at which role, and since when.
```

### islet share remove

Part of `islet share`: who else may use an environment.

```text
usage: islet share remove <env> <user> [-y] [--json]

Stop sharing an environment with someone (or org:<slug>). Their connections
end when their tokens expire, within minutes.

  -y, --yes   do not ask (needed without a terminal)
```

## Cost and storage

### islet cost

Accrued and forecast cost, by environment and provider.

```text
usage: islet cost [<env>] [--month 2026-11] [--org <slug>] [options]

What your environments cost this month: accrued so far and the month's
forecast at today's rates, by environment, provider and template. Amounts are
estimates from the provider's prices (live, bundled or a rate card; the source
is shown); where a cloud's billing is synced, what it billed is shown next to
them.

With <env>: that environment's ledger, one line per state it was in, and what
each came to.

  --month <YYYY-MM>   a past month (UTC); the current one by default
  --org <slug>        an org's month, by person too (its admins)
  --owner <user>      someone else's month (operator admins)
  --currency <code>   show amounts in this currency (EUR); your display currency
                      (islet currency) by default. Amounts are kept in US
                      dollars; converted ones are marked ≈
  --json              print the API's report (in US dollars)
```

### islet currency

The currency amounts are shown in.

```text
usage: islet currency [set <code>|unset] [--org <slug>] [--json]

The currency you see amounts in, in the console and in islet cost. Amounts
are kept in US dollars; they are converted only to show them, at the ECB's
daily reference rates or your operator's.

  set <code>     show amounts in this currency (an ISO 4217 code like EUR)
  unset          your org's choice, else US dollars
  --org <slug>   an org's currency for its amounts (its admins set it)
  --json         print the API's answer
```

### islet budget list

Monthly budgets and how this month stands. Part of `islet budget`: monthly budgets.

```text
usage: islet budget list [--json]

Your monthly budget, your orgs' (as their admin), and for an operator admin
every one: how much is spent this month, the forecast, and whether its hard
cap is refusing new environments.
```

### islet budget set

Part of `islet budget`: monthly budgets.

```text
usage: islet budget set <scope> <amount> [options]

Set a monthly budget, in the deployment's currency. Each threshold warns once a
month (a console banner and the deployment's alert webhook); with --hard-cap,
new environments and resumes in its scope are refused once it is used up.
Running environments keep running unless the deployment's policy pauses them.

  <scope>                user (yours), user:<id>, org:<slug>, template:<name>
                         (an org's as its admin; another person's or a
                         template's as an operator admin)
  <amount>               a positive number like 50 (at most 1000000000)
  --thresholds <n,...>   percentages that warn (default 50,80,100; '' for
                         none)
  --hard-cap             refuse creates and resumes past 100%
  --no-hard-cap          warn only
  --json                 print the API's budget
  --                     ends the options: what follows is never one

Changing a budget keeps what you do not give: raising the amount keeps its
hard cap and thresholds.
```

### islet budget remove

Part of `islet budget`: monthly budgets.

```text
usage: islet budget remove <scope> [-y] [--json]

Remove a monthly budget: its warnings and its hard cap stop.

  <scope>      user, user:<id>, org:<slug> or template:<name>
  -y, --yes    do not ask (needed without a terminal)
```

### islet storage

What your snapshots take, largest first.

```text
usage: islet storage [--sort size|name|snapshots|last] [--json]

What snapshots take, per environment you own or administer (live, paused,
archived, or deleted with snapshots kept): largest first, against your hosted
quota when the hosted store holds them.

  --sort <by>   size (default), name, snapshots or last (newest first)
  --json        print the API's answer
```

### islet bucket update

Change a snapshot bucket's keys or settings.

```text
usage: islet bucket update <name> [options]

Change one of your snapshot buckets: new keys (rotated at the bucket), or a
new endpoint or region. Islet tries a put, a get and a delete with what you
give before it saves anything; a value you leave out stays as it is. The
bucket and folder of one that holds snapshots cannot change.

  --access-key-id <id>         the new access key id; the secret is asked for
  --secret-access-key <@file>  the new secret access key, read from a file
                               (asked for at a terminal when left out)
  --endpoint <url>             e.g. https://s3.eu-west-1.amazonaws.com
  --region <region>
  --bucket <bucket>
  --prefix <folder/>
  --path-style <true|false>    the bucket in the path (MinIO, Ceph)
  --org <slug>                 an org's bucket (its admins)
  --json                       print the bucket as JSON
```

## Account

### islet login

Sign in; with a URL, add that instance.

```text
usage: islet login [<url>] [options]

Sign in. With a URL, Islet adds that instance and makes it the current one;
without one, it signs in to the current instance again.

An instance that signs in through your company's identity provider prints a
code to enter in your browser. Others take a token or a password:

  --token <token>    sign in with an API token (or give it on stdin)
  --username <user>  sign in with a password, asked for on the terminal
  --password-stdin   read the password from stdin
  --provider <id>    which sign-in provider checks the password (an LDAP
                     directory or Islet's own accounts; default: the first)
  --name <name>      what to call the instance here (default: its host)
  --json             print the instance and user as JSON
```

### islet logout

Forget your sign-in to this instance.

```text
usage: islet logout [<instance>]

Forget your sign-in to an instance (default: the current one). The instance
stays known: islet login signs in again, islet instance remove forgets it.
```

### islet whoami

Who you are here, and your quotas.

```text
usage: islet whoami [--json]

Who you are on the current instance, and how many environments you may run.
```

### islet instance list

The instances this CLI knows. Part of `islet instance`: the instances this CLI knows.

```text
usage: islet instance list [--json]

The Islet instances this CLI knows, and which one commands use.
```

### islet instance use

Make one the current instance. Part of `islet instance`: the instances this CLI knows.

```text
usage: islet instance use <name>

Make <name> the instance commands use. --instance <name> picks one for a
single command.
```

### islet instance remove

Part of `islet instance`: the instances this CLI knows.

```text
usage: islet instance remove <name> [-y]

Forget an instance and your sign-in to it. Nothing on the instance changes.

  -y, --yes   do not ask (needed without a terminal)
```

### islet token create

Create a scoped API token. Part of `islet token`: API tokens for scripts and CI.

```text
usage: islet token create [<name>] [--scope <s,...>] [options] [--json]

Create an API token for scripts and CI. It is printed once; store it then.

  --scope <s,...>      what it may do (repeatable): envs:read, envs:create,
                       envs:run, envs:pause, envs:delete, snapshots:write,
                       zones:request, webhooks:manage, admin (default)
  --template <name>    it creates environments only from this template
  --provider <name>    it creates environments only on this provider
  --names <prefix>*    it touches only environments named so, like ci-*
  --expires <n>d       it stops working after n days (default: the longest
                       policy allows)
  --json               print the token and its details as JSON

A token for CI jobs that create, run in and delete ci-* environments:
  islet token create ci --scope envs:create,envs:run,envs:delete --names 'ci-*'
```

### islet token list

Part of `islet token`: API tokens for scripts and CI.

```text
usage: islet token list [--json]

Your API tokens. Their values are never shown again.
```

### islet token revoke

Part of `islet token`: API tokens for scripts and CI.

```text
usage: islet token revoke <id> [-y] [--json]

Revoke an API token: it stops working at once, for every script using it.

  -y, --yes   do not ask (needed without a terminal)
```

### islet credential list

Part of `islet credential`: secrets your environments get.

```text
usage: islet credential list [--json]

Your credentials: secrets your environments get when policy names them
(from: user:<name>). Their values are never shown.
```

### islet credential set

Part of `islet credential`: secrets your environments get.

```text
usage: islet credential set <name> [--value-stdin]

Save a credential. The value is asked for on the terminal, or read from stdin.

  --value-stdin   read the value from stdin
```

### islet credential delete

Part of `islet credential`: secrets your environments get.

```text
usage: islet credential delete <name> [-y] [--json]

Delete a credential. Running environments keep the value they have; new ones
that need it fail to start until it is set again.

  -y, --yes   do not ask (needed without a terminal)
```

### islet override show

Part of `islet override`: your additions to every spec.

```text
usage: islet override show

Your overrides: a devcontainer partial applied over every environment you
create, after the repository's. It may set customizations.islet.mcp,
customizations.islet.skills and remoteEnv. Printed as JSON.
```

### islet override set

Replace your overrides from a file. Part of `islet override`: your additions to every spec.

```text
usage: islet override set --file <path> [--json]

Replace your overrides with a devcontainer partial (JSONC).
```

### islet override clear

Part of `islet override`: your additions to every spec.

```text
usage: islet override clear [-y] [--json]

Remove your overrides. Environments that exist keep what they got.

  -y, --yes   do not ask (needed without a terminal)
```

## Project

### islet init

Write .islet/devcontainer.json for this repository.

```text
usage: islet init [--image <image>] [--user <name>] [-y]

Write .islet/devcontainer.json for the repository you are in, asking a few
questions. islet new --repo then uses it, as does every environment made
for this repository once you commit it.

  --image <image>   the image (asked for on a terminal)
  --user <name>     the user commands run as (default: dev)
  -y, --yes         take the defaults without asking
```

### islet spec

Resolve a spec; which providers can run it.

```text
usage: islet spec [options]

Resolve a spec as islet new would (template, repository, your file), check it
against policy, and show which providers can run it and why others cannot.

  --template <name>       the template (islet template list)
  --repo <url>            a repository whose devcontainer.json is read
  --ref <ref>             the branch, tag or commit of --repo
  --file <path>           a devcontainer.json (JSONC) layered over those
  --runtime <name@range>  a runtime to request (repeatable)
  --provider <name>       check this provider only
  --portable              check every provider you can use (the default)
  --resolved              print the resolved spec too
  --json                  print the API's answer as JSON

Offline, with no instance, it runs the resolver here instead:

  --offline               resolve and check policy on this machine
  --defaults <file>       the operator's default layer (JSONC)
  --template-dir <dir>    templates as the broker reads them: <dir>/<name>.json
  --overrides <file>      a per-user override layer (JSONC)
  --policy <file>         policy.yaml to check against (default: permissive)
  --user <name>           the user for policy's secret checks
```

### islet template list

The templates you can use. Part of `islet template`: what environments start from.

```text
usage: islet template list [--json]

The templates you can create from: the instance's and your own.
```

### islet template show

Part of `islet template`: what environments start from.

```text
usage: islet template show <name> [--json]

Print a template's devcontainer.json as it is stored, comments and all.
```

### islet template publish

Save a file as your template. Part of `islet template`: what environments start from.

```text
usage: islet template publish <file> [options]

Save a devcontainer.json (JSONC) as one of your templates, or update it.

  --name <name>          its name (default: the file's name)
  --description <text>   one line saying what it is for
  --public               list it in the public catalog for everyone
  --json                 print the saved template as JSON
```

## Administration

### islet provider add

Part of `islet provider`: where environments run.

```text
usage: islet provider add <kind> [<name>] [options]

Add a provider of your own: a cluster, or another kind this instance offers.
The fields come from the instance (islet provider add lists the kinds; --setup
shows how to prepare one). Islet tests the connection, then saves it.

  --set <key>=<value>   a field's value, e.g. --set namespace=dev or
                        --set auth.token=@token.txt (@ reads a file);
                        repeatable; lists are comma-separated
  --from-file <file>    the fields as a YAML or JSON object (--set wins)
  --description <text>  a description
  --setup               print the kind's fields, setup steps and permissions,
                        and stop (with --json: the kind, its steps filled in)
  -y, --yes             ask for nothing: what is missing is an error
  --json                print the saved provider
```

### islet provider list

The providers you can use. Part of `islet provider`: where environments run.

```text
usage: islet provider list [--json]

The providers you can create environments on: the instance's, and your own
clusters.
```

### islet provider check

Check one of your providers again. Part of `islet provider`: where environments run.

```text
usage: islet provider check <name> [--json]

Check a provider again. For one of your own: Islet reaches it, signs in and
checks what it may do there; exits 1 when a check fails. For any provider:
what works there for disk snapshots and fork, and why anything does not.
```

### islet provider remove

Remove one of your providers. Part of `islet provider`: where environments run.

```text
usage: islet provider remove <name> [-y]

Remove one of your own providers. Its environments must be deleted first.

  -y, --yes   do not ask (needed without a terminal)
```

### islet provider test

Run the conformance suite on a provider. Part of `islet provider`: where environments run.

```text
usage: islet provider test [options] -- <provider command...>

Run the conformance suite against any CLI provider: create, ready, connect,
pause, resume and delete, idempotency and the error cases. Exits 1 if a step
fails. For one of Islet's own: -- islet provider serve docker

  --image <image>       the test environment's image (default alpine:3.20)
  --runtime <name>      a runtime to request, e.g. echo (repeatable)
  --timeout <seconds>   how long each wait may take (default 300)
  --json                print the results as JSON
```

### islet airgap mirror

Fetch a release into one bundle file. Part of `islet airgap`: carry a release across an air gap.

```text
usage: islet airgap mirror <islet-release.yaml> --out <bundle.tar> [options]

On the connected side of an air gap: fetch every artifact the release
manifest lists, by digest, check each one, and write one tar with the
manifest, an index of sha256 digests, and the artifacts.

  image          fetched from the registry API with every platform, every
                 manifest and blob checked (no Docker needed)
  oci-artifact   fetched from the registry API, every manifest and blob
                 checked
  npm            npm pack <name>@<version>; its sha256 must be the digest
  file           downloaded (https, http or file URL); its sha256 must be
                 the digest

  --out <file>   the bundle to write
  --plain-http   reach every registry in the manifest over plain HTTP (test
                 registries); localhost and 127.0.0.1 always are
  --json         print the bundle's index as JSON

A registry that asks for credentials gets them from Docker's config.json
(auths entries; credential helpers are not run).
```

### islet airgap import

Verify a bundle and publish it inside. Part of `islet airgap`: carry a release across an air gap.

```text
usage: islet airgap import <bundle.tar> [options]

Inside the air gap: check every artifact in a bundle from islet airgap mirror
against the digests in its manifest and, only when all of them match,
publish them. Any mismatch exits 1 with nothing imported.

  image          pushed to <registry>/<name>:<tag> over the registry API,
                 with the same digest (no Docker needed)
  oci-artifact   pushed to <registry>/<name>:<tag> over the registry API
  npm            npm publish to --npm-registry, or copied to --out
  file           copied to --out (default ./islet-import)

<tag> is the tag in the artifact's ref, else the release version.

  --registry <host[/prefix]>  where images and OCI artifacts go
  --npm-registry <url>        where npm packages go
  --out <dir>                 where files go (default ./islet-import)
  --manifest <trusted.yaml>   compare with a copy of the manifest carried
                              separately (recommended)
  --verify-only               check, and publish nothing
  --plain-http                reach --registry over plain HTTP; localhost and
                              127.0.0.1 always are
  --json                      print what was imported as JSON

--registry's host gets ISLET_REGISTRY_USERNAME and ISLET_REGISTRY_PASSWORD
when it asks for credentials (else Docker's config.json auths entry for it);
no other host is sent them, and nothing prints them.
```

### islet admin billing

Subscriptions the payment provider has that Islet refused. Part of `islet admin`: the operator's own tasks.

```text
usage: islet admin billing conflicts [--all] [--json]
       islet admin billing bind <subscription> <org> [--json]
       islet admin billing resolve <conflict> [--json]

For this Islet's operator admins, on the hosted service with payments on:
what the payment provider said that Islet's records refused. That is a
subscription no checkout of Islet's made (support made it in Paddle's
dashboard, say), a second one for an org, one for an org deleted since (it
is canceled and refunded), or one at a price that is not Team's.

  conflicts   list them, newest first; open ones unless --all
  bind        bind a subscription to an org, once Islet has checked it at
              the payment provider: live, at a Team price, no other org's,
              and the org has no live one; its conflicts are resolved
  resolve     mark a conflict looked into
```

### islet webhook add

Part of `islet webhook`: events sent to your URLs.

```text
usage: islet webhook add <url> --events <event,...> [options]

Send events to a URL. Each delivery is signed with the webhook's secret
(printed once, now) and retried with backoff for about a day.

  --events <list>         comma-separated and repeatable; the events are
                          listed below
  --org <slug>            the org's webhook (its admins manage it, it gets the
                          org's events) instead of yours
  --description <text>    a note for whoever manages it
  --json                  print the webhook, its secret included

Events:
  env.ready, env.paused, env.resumed, env.archived, env.failed, env.deleted,
  env.snapshot, env.forked, env.moved, network.path_changed, zone.requested,
  zone.approved, zone.released, budget.warning, budget.exceeded,
  storage.warning
```

### islet webhook list

Your webhooks and how they are doing. Part of `islet webhook`: events sent to your URLs.

```text
usage: islet webhook list [--json]

Your webhooks, and those of the orgs you administer, with how each one's
latest delivery went.
```

### islet webhook test

Send a test event now. Part of `islet webhook`: events sent to your URLs.

```text
usage: islet webhook test <id> [--json]

Send a webhook.test event now, once, and print what the receiver answered.
Exits 1 when it was not delivered.
```

### islet webhook deliveries

Part of `islet webhook`: events sent to your URLs.

```text
usage: islet webhook deliveries <id> [--json]

A webhook's recent deliveries, newest first: each event, its attempts, and
how the last one went. Kept for 30 days.
```

### islet webhook redeliver

Send a delivery again now. Part of `islet webhook`: events sent to your URLs.

```text
usage: islet webhook redeliver <id> <delivery> [--json]

Send a failed or waiting delivery again now. Exits 1 when it was not
delivered (a waiting one keeps retrying).
```

### islet webhook rotate

Replace a webhook's secret. Part of `islet webhook`: events sent to your URLs.

```text
usage: islet webhook rotate <id> [--json]

Replace the webhook's signing secret. Deliveries from now on are signed with
the new one, printed once; give it to your receiver first.
```

### islet webhook remove

Part of `islet webhook`: events sent to your URLs.

```text
usage: islet webhook remove <id> [-y] [--json]

Delete a webhook and its delivery log. Deliveries waiting to be retried are
dropped.

  -y, --yes   do not ask (needed without a terminal)
```

### islet agent enroll

A one-time token and the command that starts an agent. Part of `islet agent`: the agent that runs your providers (docs/agent.md).

```text
usage: islet agent enroll [--minutes <n>] [--json]

Make a one-time enrollment token and print the command that starts an agent
with it. Run that command on the machine that holds your provider
credentials: a laptop, a server, or a pod in your cluster. The token works
once, for 15 minutes unless --minutes says otherwise (at most 60).
```

### islet agent start

Run the agent here: your providers, your gateway. Part of `islet agent`: the agent that runs your providers (docs/agent.md).

```text
usage: islet agent start [--control-plane <url>] [--enroll <token>]
                         [--config <agent.yaml>] [--name <name>]
                         [--state-dir <dir>]

Run the agent: it registers the providers in agent.yaml (their credentials
stay here) and its gateway with the control plane, then waits for work.
Every connection is one it opens; nothing connects to it but your own
shells, through its gateway. It runs until stopped (Ctrl-C, SIGTERM).

  --control-plane <url>  the control plane (ISLET_AGENT_CONTROL_PLANE); once
                         enrolled, the one it enrolled with
  --enroll <token>       enroll first with a token from islet agent enroll
                         (ISLET_AGENT_ENROLL); its credential is kept in the
                         state directory
  --config <file>        agent.yaml (ISLET_AGENT_CONFIG): providers, gateway,
                         policy
  --name <name>          its name in agent lists (default: this host's name)
  --state-dir <dir>      credential, gateway token, audit log and status
                         (ISLET_AGENT_STATE_DIR; default
                         $XDG_STATE_HOME/islet/agent)
```

### islet agent status

The agent on this machine, from its state. Part of `islet agent`: the agent that runs your providers (docs/agent.md).

```text
usage: islet agent status [--config <agent.yaml>] [--state-dir <dir>] [--json]

What the agent on this machine last said about itself: whether it runs,
when it last heard from the control plane, its providers and gateway, and
the calls it ran, refused and failed. Read from its state directory (found
as islet agent start finds it: --state-dir, ISLET_AGENT_STATE_DIR, then
agent.yaml's stateDir); it asks nothing of the control plane.
```

### islet agent list

Your agents, last seen, providers, gateway. Part of `islet agent`: the agent that runs your providers (docs/agent.md).

```text
usage: islet agent list [--json]

Your agents: when each last polled, its version, providers and gateway,
and calls waiting for it.
```

### islet agent revoke

Stop an agent's credential working. Part of `islet agent`: the agent that runs your providers (docs/agent.md).

```text
usage: islet agent revoke <id> [-y]

Revoke an agent: its credential stops working at once, calls waiting for
it fail, and its gateway is unregistered. Its environments stay listed;
calls to them fail until an agent registers their provider again.

  -y, --yes   do not ask (needed without a terminal)
```

### islet agent rotate

A new credential for the agent here. Part of `islet agent`: the agent that runs your providers (docs/agent.md).

```text
usage: islet agent rotate [--config <agent.yaml>] [--state-dir <dir>]

Give the agent on this machine a new credential and keep it in its state
directory (found as islet agent start finds it); the old one stops working.
A running agent takes the new one from there the next time the old one is
refused.
```

### islet server start

Run the broker and gateway (--local: here). Part of `islet server`: run Islet: the broker, with its gateway.

```text
usage: islet server start --config <broker.yaml> [--no-gateway]
       islet server start --local [--port <n>] [--data <dir>] [--bundle <b>]

Run the broker (the API, the console and background work) with the gateway
in the same process when broker.yaml has a gateway section.

--local runs Islet on this machine for one person: the broker and gateway on
localhost, the Docker provider, and an embedded Postgres (PGlite) in the data
directory. It signs this CLI in as you, so islet new works at once.

  --config <file>   broker.yaml
  --no-gateway      run the broker alone; run islet gateway start elsewhere
  --local           the quickstart on this machine (needs Docker)
  --port <n>        --local: the API's port (default 7080; the gateway's is
                    the next one)
  --data <dir>      --local: where its data lives (default
                    ~/.local/share/islet/local)
  --bundle <b>      --local: the environment bundle, a directory or an image
                    (default: this checkout's packages/bundle/dist, else the
                    published bundle image)
```

### islet gateway start

Part of `islet gateway`: run a gateway on its own.

```text
usage: islet gateway start --config <gateway.yaml>
       islet gateway start --broker <url> [--listen <host:port>]

Run a gateway on its own: it checks the broker's tokens and carries traffic
to environments. With --config it is the operator's: the file needs
publicUrl, gatewaySecret and a gateway section; a broker.yaml works too.
With --broker it is one you registered (the console's Gateways page): its
token is read from ISLET_GATEWAY_TOKEN, and it serves only the
environments of the providers you attach it to.

Options:
  --listen <host:port>   where a registered one listens (default 0.0.0.0:8081)
```

### islet provider serve

Run a built-in provider on its own. Part of `islet provider`: where environments run.

```text
usage: islet provider serve <kind> [options] <verb> < request.json
       islet provider serve <kind> [options] --serve ...

Run one of Islet's providers on its own: as a CLI provider, one verb per
call with the request on stdin, or with --serve as an HTTP provider. In
broker.yaml, a provider's cli is this command, so it needs no install.

Kinds: docker, kubernetes, ssh, devpod, aws, hetzner, memory (memory is for
tests). Each takes its own options; see the provider guides at /docs on
any broker (docs/providers in the repository). A third-party provider is
any program that speaks the provider protocol.
```

## Inside an environment

These are listed by `islet help` only inside an environment, and run anywhere.

### islet zone kinds

The kinds of zone you may ask for. Part of `islet zone`: places to deploy into and test against.

```text
usage: islet zone kinds

The kinds of zone this environment may ask for, their units and options.

Prints JSON. Zones are extra places to deploy into, test against or spread
across; Islet removes what you deployed when the app or the zone goes.
```

### islet zone request

Part of `islet zone`: places to deploy into and test against.

```text
usage: islet zone request --reason <text> [options]

Ask for a zone: a namespace, a compose network, VMs or devices (see islet
zone kinds). Within policy's limits it is granted at once; beyond them it
waits for an approver, who reads --reason.

  --reason <text>         why, for an approver (required)
  --kind <kind>           the kind of zone (islet zone kinds lists them)
  --cpus <n>              CPUs
  --memory <size>         memory, e.g. 8gb
  --pods <n>              pods (namespace zones)
  --unit <name=n>         another unit the kind counts (repeatable)
  --option <name=value>   an option the kind takes (repeatable)
  --namespace <ns>        a fixed namespace policy allows
  --duration <time>       how long it is needed, e.g. 30h: approved up front

Prints JSON. Zones are extra places to deploy into, test against or spread
across; Islet removes what you deployed when the app or the zone goes.
```

### islet zone list

Part of `islet zone`: places to deploy into and test against.

```text
usage: islet zone list

This environment's zones, as a JSON array (kinds and apps print one too).

Prints JSON. Zones are extra places to deploy into, test against or spread
across; Islet removes what you deployed when the app or the zone goes.
```

### islet zone get

One zone: state, checkpoint, approvals. Part of `islet zone`: places to deploy into and test against.

```text
usage: islet zone get <zone>

One zone: its state, checkpoint and pending approvals.

Prints JSON. Zones are extra places to deploy into, test against or spread
across; Islet removes what you deployed when the app or the zone goes.
```

### islet zone wait

Wait until it is ready or denied. Part of `islet zone`: places to deploy into and test against.

```text
usage: islet zone wait <zone> [--timeout 15m]

Wait until the zone is ready, denied or released. Exits 0 when ready, 1 when
denied, released or failed, 3 when the timeout passes.

Prints JSON. Zones are extra places to deploy into, test against or spread
across; Islet removes what you deployed when the app or the zone goes.
```

### islet zone deploy

Deploy an app into a zone. Part of `islet zone`: places to deploy into and test against.

```text
usage: islet zone deploy <zone> <app> --file <file>

Deploy (create or update) an app: Kubernetes manifests for a namespace zone,
a compose file for a compose zone. --file - reads stdin, so
helm template ./chart | islet zone deploy <zone> <app> --file - works.
Objects a redeploy no longer lists are removed.

Prints JSON. Zones are extra places to deploy into, test against or spread
across; Islet removes what you deployed when the app or the zone goes.
```

### islet zone apps

The zone's apps and their objects. Part of `islet zone`: places to deploy into and test against.

```text
usage: islet zone apps <zone>

The zone's apps, and the state of each object.

Prints JSON. Zones are extra places to deploy into, test against or spread
across; Islet removes what you deployed when the app or the zone goes.
```

### islet zone logs

Part of `islet zone`: places to deploy into and test against.

```text
usage: islet zone logs <zone> <app> [--tail 200]

An app's logs, the last --tail lines of each source. --json prints the
API's { sources: [{ source, lines }] }.
```

### islet zone remove

Remove an app: exactly what was deployed. Part of `islet zone`: places to deploy into and test against.

```text
usage: islet zone remove <zone> <app>

Remove an app: exactly the objects Islet deployed for it.

Prints JSON. Zones are extra places to deploy into, test against or spread
across; Islet removes what you deployed when the app or the zone goes.
```

### islet zone connect

Credentials and variables to reach a zone. Part of `islet zone`: places to deploy into and test against.

```text
usage: islet zone connect <zone> [--out <dir>]

How to reach the zone: writes its kubeconfig, keys or other files under
--out (default ~/.islet/zones/<zone>) and prints the variables to export.
They can read, follow logs, exec and port-forward, not write. They expire:
run it again for fresh ones.

Prints JSON. Zones are extra places to deploy into, test against or spread
across; Islet removes what you deployed when the app or the zone goes.
```

### islet zone resize

Part of `islet zone`: places to deploy into and test against.

```text
usage: islet zone resize <zone> --cpus <n> --memory <size> --reason <text>

Ask for a different size, with a reason for an approver.

Prints JSON. Zones are extra places to deploy into, test against or spread
across; Islet removes what you deployed when the app or the zone goes.
```

### islet zone extend

Answer the lifetime checkpoint. Part of `islet zone`: places to deploy into and test against.

```text
usage: islet zone extend <zone> --by <time> --reason <text>

Answer the zone's lifetime checkpoint, or move it ahead (--by 4h). A zone in
state checkpoint is released unless it is extended by checkpoint.respondBy.

Prints JSON. Zones are extra places to deploy into, test against or spread
across; Islet removes what you deployed when the app or the zone goes.
```

### islet zone touch

Keep it after this environment goes idle. Part of `islet zone`: places to deploy into and test against.

```text
usage: islet zone touch <zone> [--for 2h]

Keep the zone after this environment goes idle, for unattended jobs.

Prints JSON. Zones are extra places to deploy into, test against or spread
across; Islet removes what you deployed when the app or the zone goes.
```

### islet zone release

Part of `islet zone`: places to deploy into and test against.

```text
usage: islet zone release <zone>

Give the zone back: every app in it is removed first.

Prints JSON. Zones are extra places to deploy into, test against or spread
across; Islet removes what you deployed when the app or the zone goes.
```

### islet package find

Find a package in every repository. Part of `islet package`: packages from Artifactory.

```text
usage: islet package find <ecosystem> <name> [<version>]

Find a package: in the default repository first, then in every repository of
that type, with the command that installs it from where it is.

Packages come from Artifactory, the only package source in this environment.
Add --json for JSON.
```

### islet package setup

Write or repair the tools' configs. Part of `islet package`: packages from Artifactory.

```text
usage: islet package setup <ecosystem|all>

Write or repair the package tools' configs (npm, pip, uv, maven, go, apt, ...)
for Artifactory. Run it when a tool can't reach an index, or after you
installed one. apt and rpm need sudo.

Packages come from Artifactory, the only package source in this environment.
Add --json for JSON.
```

### islet package doctor

What is set up, and how to fix the rest. Part of `islet package`: packages from Artifactory.

```text
usage: islet package doctor

What is set up, and how to fix what isn't; and where each tool came from.

Packages come from Artifactory, the only package source in this environment.
Add --json for JSON.
```

### islet package install

An OS package from another repository. Part of `islet package`: packages from Artifactory.

```text
usage: islet package install <apt|rpm> <package>... --repo <repository>

Install an OS package from a repository that isn't this environment's source,
for this one install. Needs sudo: sudo islet package install apt jq --repo r

Packages come from Artifactory, the only package source in this environment.
Add --json for JSON.
```

### islet package search

Package names across repositories. Part of `islet package`: packages from Artifactory.

```text
usage: islet package search <ecosystem> <query>

Package names matching <query> in every repository of that type.

Packages come from Artifactory, the only package source in this environment.
Add --json for JSON.
```

### islet package tags

Part of `islet package`: packages from Artifactory.

```text
usage: islet package tags <image>

An image's tags in every docker repository.

Packages come from Artifactory, the only package source in this environment.
Add --json for JSON.
```

### islet package repos

Repositories, and each ecosystem's default. Part of `islet package`: packages from Artifactory.

```text
usage: islet package repos [<ecosystem>]

The repositories, with each ecosystem's default.

Packages come from Artifactory, the only package source in this environment.
Add --json for JSON.
```

### islet package mcp

The same, as MCP tools over stdio. Part of `islet package`: packages from Artifactory.

```text
usage: islet package mcp

Serve find, search, tags, repos, setup and doctor as MCP tools over stdio.
Agents in this environment have it already.
```

### islet network hosts

Peer names and addresses in this environment's networks. Part of `islet network`: environment networks across providers.

```text
usage: islet network hosts [--json]

The names and addresses of this environment's network peers, as /etc/hosts
lines (also in the file ISLET_PEERS names). Where the environment cannot
write /etc/hosts (a restricted platform), resolve names from here.
```

### islet identity token

Part of `islet identity`: workload identity for this environment.

```text
usage: islet identity token [--audience <aud>] [--json]

Print a workload identity token for this environment: an OIDC token from
Islet's issuer that a cloud trusts to assume a role, with no stored keys.
Its subject is env:<owner>/<envId>, the same on any provider and after a
rename; its env_name claim is the environment's name now.

  --audience <aud>   the audience the cloud expects (sts.amazonaws.com, a GCP
                     workload identity provider, api://AzureADTokenExchange);
                     default islet, whose token is also kept fresh in the
                     file ISLET_IDENTITY_TOKEN_FILE names
  --json             the token, its audience and when it expires
```

## Designed, not built yet

Typing one of these says it is not available yet and exits 1.

| Command | What it will do |
| --- | --- |
| `islet logs` | bootstrap and runtime logs (phase 2b) |
