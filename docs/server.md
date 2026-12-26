# KERF on a server of your own

A desk on a server near the exchange answers it sooner than a laptop far away (Paper models 75 ms
against 380 ms), and it keeps running when the laptop sleeps. One command installs it as a service. Nothing on the server listens
on an outside address: you reach the desk over an SSH tunnel, and no key leaves the server.

Needs: a Linux with systemd and glibc 2.31 or newer (Ubuntu 22.04 and 24.04, Debian 12), x86-64, `sudo`.
From a clean Ubuntu 24.04 to a bot quoting in Paper took about 5 minutes in one run: the install itself a
few seconds, Python and the bot's SDK half of the time, the rest copying and typing.

## Install

```
# on the server
v=$(curl -sL -o /dev/null -w '%{url_effective}' https://github.com/kerfdesk/kerf/releases/latest); v=${v##*/}
f=kerf-$v-linux-x64.tar.gz; b=https://github.com/kerfdesk/kerf/releases/download/$v
curl -LO $b/$f -O $b/SHA256SUMS.txt && sha256sum -c SHA256SUMS.txt --ignore-missing && tar -xzf $f
cd kerf-$v-linux-x64 && sudo ./kerf server install
```

`server install` does, in order (`--dry` prints it and changes nothing):

1. a system user `kerf`, home `/var/lib/kerf`, no login shell;
2. the binary at `/usr/local/bin/kerf`;
3. `/etc/kerf`, owner `kerf`, mode 700;
4. `/etc/kerf/vault-password`: a random password of the encrypted vault the agent key is kept in,
   owner `kerf`, mode 600 (an existing one is kept);
5. `/var/lib/kerf/kerf.toml`: the desk on `127.0.0.1:8787` only, keys in the vault, the agent
   approved for 30 days (`agent_valid_days = 30`), no browser;
6. `/etc/systemd/system/kerf.service`: `kerf run --headless --api --paper` as `kerf`; it may write
   `/var/lib/kerf` and nothing else (`ProtectSystem=strict`, `ProtectHome`, `NoNewPrivileges`,
   `PrivateTmp`, `UMask=0077`), and starts again after a failure;
7. `systemctl enable --now kerf`.

Options: `--port 8790`, `--user name`, `--network testnet`.

## Reach it

Two steps. (In KERF on your computer, **Connect a bot** -> **Set it up there** gives these commands ready to copy, for a desk
installed with `--port 8790`, so that it does not meet your own KERF on 8787.)

```
# on your computer: the tunnel (keep it open)
ssh -N -L 8787:127.0.0.1:8787 you@server

# on the server: the sign-in link; open it on your computer, as printed
sudo kerf server as attach --print
```

The link names the desk `localhost` (`http://localhost:8787/?k=...`), not `127.0.0.1`, and that is the
address to keep it open at. A browser sends the cookies of `127.0.0.1` to every port of it: by number,
the server's page would be sent the sign-in of a KERF that runs on your own computer, and that desk
would be sent the server's. The name `localhost` is another host to the browser, so the server's page is kept
apart from every desk at `127.0.0.1`. It is not kept apart from another desk that is opened by name: `localhost`
shares its cookies across ports too, and two desks on the same port are one site (one sign-in, one page storage).
So **each server gets a port of its own** (`sudo kerf server install --port 8790` on one, `--port 8791` on the next),
and the tab of one server is closed before another server is opened on a port it used. If a KERF of your own
already uses port 8787, install the server's desk on another (`--port 8790`) and forward that one: the port is the
same on both sides.

`sudo kerf server as <command>` runs any kerf command as the desk's user, with its config and
vault: that is how the agent is made and the desk is asked.

## The agent

```
sudo kerf server as agent-new --network mainnet
```

The desk stops for the few seconds the command takes and starts again. The agent key is born on the server and stays in its vault. Approve it in the desk's Setup with
your main wallet in your own browser (on app.hyperliquid.xyz/API instead, choose 30 days or fewer): the main key is never on the server. The approval carries its
end (`valid_until`): the agent lapses after 30 days and Hyperliquid refuses its orders from then
on; make a new one and approve it again. An agent cannot withdraw or transfer.

## A bot

```
sudo kerf server as bots new --name mm --coins BTC --chaos --ack-host-risk
```

It prints the bot's address: the one line the bot changes (see [bots.md](bots.md)). The bot
starts in Paper; `bots checklist <id>` shows what stands between it and LIVE. `bots list` lists them.

## Live

```
sudo kerf server as mainnet-live unlock
sudo kerf server live on      # the desk restarts in Live at once: no further question is asked
sudo kerf server live off     # back to Paper
```

A bot reaches LIVE only by a person's move from PAPER or REPLAY, with the checklist as advice and the limits you chose (see [bots.md](bots.md)).

## Status and removal

```
sudo kerf server status       # service, PAPER/LIVE, address, whether the port is open outside
sudo kerf server uninstall    # stops and removes the service; data and password stay
```

## What is protected and what is not

- The port: the desk binds 127.0.0.1 only; `server status` says so, or names any outside address.
- The agent key: in the vault, encrypted with the password file only `kerf` can read. Someone with
  root on the server can read both: a stolen agent can trade (not withdraw) until it lapses or you
  remove it in Hyperliquid's API page. Keep only working capital on the account the server trades.
- The bots: each has its token and limits; a stolen token trades within them only.
