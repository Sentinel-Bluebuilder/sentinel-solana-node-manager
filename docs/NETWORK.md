# Network and relay

A node works only when a stranger on the internet can open a connection to it. Most homes allow that after a
router setting. Some do not: many providers share one public address between customers (carrier NAT), and then
no setting at home helps. The **Network** page finds out before anything is paid, and sets up the way around it.

## How the app decides

| Question | Source | How sure |
|---|---|---|
| Did somebody outside connect? | Globalping, then ifconfig.co | Proof, for TCP |
| Which address does the router have? | The router, over UPnP | Proof |
| Which device holds our public address? | A route to that address: every device that passes the packet on does not hold it | Proof when three devices pass it on, or the holder answers |
| Are there provider addresses on the way? | `100.64.0.0/10` on the route | Hint |

A router often answers neither UPnP nor the route. Then the page says what is missing and offers the outside check.

| Verdict | Meaning | What to do |
|---|---|---|
| `reachable` | An outside computer connected | Deploy |
| `direct` | This computer holds the public address | Allow the ports in its firewall |
| `ports` | The router holds it | Forward the ports, by hand or with **Open ports on the router** |
| `two-routers` | A second router stands in between | Forward on both, or bridge mode on the outer one, or a relay |
| `carrier` | The provider shares the address | Public IP from the provider, a relay, or a node on a server |
| `vpn` | The default connection is a VPN | Turn it off and check again |
| `unknown`, `offline` | Not enough was answered | Outside check, or fix the connection |

The verdict comes first: the route is only followed when the router did not settle it. Cable or Wi-Fi, firewall and
IPv6 are read after it and decide nothing. "Closed" is only said when a node was running on the port: without one the app
answers, and this computer's firewall can stop the app and still let a node through. Then the page says "Not proven".

A red triangle next to **Network** in the sidebar means users cannot get in and no working relay carries the nodes.

The outside services learn the public address and the port. A node publishes both on chain. Globalping allows about
250 checks an hour, so *Check again* repeats an outside check only when it is less than ten minutes old.

## A node on a server

Most providers have a firewall of their own in front of the server (security group, cloud firewall). The app cannot see
or change it, but it can measure it before the bond is paid:

1. A rule on the server lets the node's ports in for 90 seconds and counts what arrives. It goes away by itself.
2. This computer connects to every port (TCP) and sends every port a packet (UDP), at the address the node will publish.
3. What was sent and not counted was stopped on the way. The app names those ports.

Nothing is installed. When TCP looks closed, a computer elsewhere tries too: if that one gets through, the user's own
network is the problem, not the server, and the deploy goes on. A batch skips that question.

**Test connection** and **Test all SSH** run the check; every deploy to a server runs it again before it pays. Closed
ports stop the deploy, nothing is paid. **Deploy anyway** (`--skip-port-check`) goes past it. In a batch the closed
servers are left out and the others deploy. After a deploy the app asks the public address itself and says when users
cannot connect. Docker opens a node's ports in `firewalld` and `iptables` by itself; `ufw` gets a rule that goes with the node.

## The network of one node

Every node's page has a **Network** tab in the form of the Network page: what is known on top, the way to the internet with eight fields,
then the node's ports with **Check** from outside and its public address. A field that cannot be read stays in place as "Not known", and the
top says why, with the button that helps. `components/NetworkDetails.tsx` draws both, and an outside answer shows on both.

| Node | Where the fields come from |
|---|---|
| On this computer | The same reading as the Network page. Behind a relay the path shows the relay and its address |
| On a server | `services/node-network.ts` reads the server over its SSH login and changes nothing there; ipwho.is names the provider of the public address |

One reading per server is kept for ten minutes; **Check again** reads anew. Without a login the tab shows the public part and offers
**Reconnect server**. The server's own firewall is shown, the provider's cannot be: **Check** is what proves that users get in. Virtual
network cards often report no link speed, so that field then says "Not known".

## The relay

```
client ──▶ your server (public address) ══ WireGuard ══▶ container on this computer ──▶ node
```

This computer dials out, so nothing is opened at home. The server forwards only the node ports and cannot start
any other connection to this computer. VPN traffic stays encrypted on the way; the server sees who connects and
how much, not what is inside.

The node accepts one request a second from each address. Behind a relay all users could look like one, and with several
at once most would be refused. So the server passes each user's address on, and the container spreads users over 64
addresses on Docker's network, always the same one for the same user. With ten users at once 29 of 30 requests got
through; with one shared address it was 5 of 30. The node never sees the user's real address.

Packets in the tunnel are at most 1340 bytes. Larger ones get lost without a word at some providers, and Hysteria2 needs
at least 1308. The relay check sends full-size packets and loads the node's own page through the public address.
A node behind the relay therefore runs WireGuard and AmneziaWG with a tunnel of 1280 (the least the daemon takes; with
the 60 bytes around it, 1340 exactly), and AmneziaWG without padding of data packets (`s4 = 0`). Users take the size
from the node. Before this, AmneziaWG connected and then carried nothing. The app sets it on deploy and on every
settings change, and sets the usual 1420 back when the node leaves the relay (`fitTunnel` in `node-config.ts`).

**OpenVPN and the packet size.** OpenVPN runs a 1500 tunnel that the daemon gives no setting for, so its packets
outgrew the relay's 1340, were split, and were lost: the user connected and got nothing (Windows and Mac, 2026-12-15).
Every node on this computer now caps the TCP it forwards at 1160 bytes a segment (`NODE_MSS` in `docker.ts`, an nft
rule set at every container start, before the daemon). OpenVPN through the relay then carried 2.28 MB/s down, 0.68 up
on Windows, with no packet split anywhere. A node the relay moves on or off gets a new container, so it has the rule.

**The helper's script on Windows.** The relay helper keeps `relay.sh` open (bash reads its script as it runs) through
Docker Desktop's file sharing, so Windows refuses to replace the file under it (EPERM). Setting up again or Repair
therefore remove the old helper first, and leave an unchanged script alone.

**Windows and Mac.** Tested on GitHub's `windows-2025` and `macos-15-intel` machines with real Docker Desktop, both against
a relay in the US and paying users in Europe. All six protocols carry data (0.7-2.6 MB/s), 10 users at once work, and on
Windows every break heals the same way as on Linux: Docker restart (users back in 18 s), Docker's machine killed, a 5
minute cut, helper crash or deletion (Repair), and the app closed. On the Intel Mac the same breaks of the server, the
line, the helper and a Docker restart heal too (users back in 0-28 s); killing Docker's machine there took the rented
Mac's whole network down, so that row and the ones after it say nothing about the relay. Not tested: real sleep, and
Apple silicon (GitHub's Apple silicon machines cannot run Docker Desktop: no virtual machine inside one).

**Known limits.** With a Docker network smaller than /24 (`bip` /25, /26) there is no room for the 64 addresses: the
node works, but all users share one address and its one request a second. The tunnel uses 10.213.77.0/30. Other
networks may use that range too, at home or on the server, but not Docker's own default network: then no user gets in.

When the tunnel breaks, the node shows **Relay not connected** and Activity gets a line, also when it is back.

**Server:** any Linux VPS with systemd, a public IPv4 address and root or passwordless sudo. The smallest size is
enough. All node traffic passes through it twice, so check its traffic limit. Choose a place close to you.

**Firewall of the provider** (security group, cloud firewall): UDP 51820, and TCP and UDP 20000-20100.
The app opens `ufw` and `firewalld` on the server by itself, but cannot reach the provider's own firewall.

**Setup** logs in, checks the server without changing it, installs `wireguard-tools` and `nftables` when missing,
starts the tunnel and the container `sentinel-relay`, then tests every node port through the public address: TCP by
connecting, UDP by sending test packets that the server counts. Both sides survive a restart.

**Files.** Server: `/etc/wireguard/nmrelay*`, table `ip nmrelay`, service `wg-quick@nmrelay0`. This computer: the
`relay` folder in the app's data. Each side's private key is made there and never leaves it.

Tested on Debian 12, Ubuntu 24.04 (`ufw` on) and Rocky Linux 9 (dnf, `firewalld`, SELinux). Servers with yum or apk are
attempted, not tested.

## Automated test

`node tests/e2e/network-e2e.mjs --logins <file.json>` runs all of the above against the running app through its CLI:
verdict, port check with every kind of block, deploy, outside check, paid connection, removal, and the relay with a
broken tunnel. It spends test tokens.

## Open source this builds on

| Project | Licence | Use |
|---|---|---|
| [@xmcl/nat-api](https://github.com/Voxelum/x-minecraft-launcher) | MIT | UPnP: router address, port entries |
| [systeminformation](https://github.com/sebhildebrandt/systeminformation) | MIT | Adapter, gateway, Wi-Fi |
| [Globalping](https://github.com/jsdelivr/globalping) | public API | Check from outside |
| [WireGuard](https://www.wireguard.com/), nftables | GPL-2.0, separate programs | The tunnel |

Ideas, no code: [CGNAT-detector](https://github.com/sanderjo/CGNAT-detector) (route to one's own address),
[PortHole98](https://github.com/zirharayane/PortHole98) and [CheckCGNAT](https://github.com/giftbalogun/CheckCGNAT)
(compare router and public address), [Bypass_CGNAT](https://github.com/mochman/Bypass_CGNAT),
[docker-wireguard-tunnel](https://github.com/DigitallyRefined/docker-wireguard-tunnel) and
[selfhosted-gateway](https://github.com/fractalnetworksco/selfhosted-gateway) (relay on a small server).
Not used: `@achingbrain/nat-port-mapper` removes entries without naming the protocol and needs UPnP 2; `nat-upnp`,
`nat-pmp` and `stun` are unmaintained; frp, rathole and nps add a proxy in the path and a program on both sides.

## Before and after a local deploy

The network is read when the app starts. Deploy locally shows the result next to its button: how users will connect, or why they cannot. On a blocked network the deploy stops before it pays. A working relay is used without asking, unless users are known to get in directly; its server's ports are tried before the payment. An outside answer counts for its own port, and "closed" is asked again after ten minutes. *Deploy anyway* (`--skip-port-check`) goes past the check. Afterwards a node nobody can reach reads "Users cannot connect" and not "Online".
