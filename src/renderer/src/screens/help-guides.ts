import type { Route } from '../store/app';
import { type Msg, msg } from '../i18n';

type GuideRoute = Extract<Route, {
  name: 'wallet' | 'earnings' | 'usage' | 'nodes' | 'deploy-local' | 'deploy-ssh' | 'deploy-ssh-batch' | 'manage-docker' | 'on-chain-specs'
  | 'activity' | 'settings' | 'cli' | 'system' | 'network';
}>;

type HelpPoint = Msg | [label: Msg, text: Msg];

export interface HelpGuide {
  title: Msg;
  points: [HelpPoint, HelpPoint, HelpPoint];
  command?: string;
  action: { label: Msg; route: GuideRoute } | { label: Msg; exportDiagnostics: true };
}

interface HelpSection {
  label: Msg;
  heading: Msg;
  intro: Msg;
  guides: HelpGuide[];
}

const myNodes = { label: msg('Open My Nodes'), route: { name: 'nodes' } } as const;
const thisComputer = { label: msg('Deploy locally'), route: { name: 'deploy-local' } } as const;
const cloudServer = { label: msg('Deploy via SSH'), route: { name: 'deploy-ssh' } } as const;
const wallet = { label: msg('Open wallet'), route: { name: 'wallet' } } as const;
const earnings = { label: msg('Open Earnings'), route: { name: 'earnings' } } as const;
const usage = { label: msg('Open Usage'), route: { name: 'usage' } } as const;
const network = { label: msg('Open Network'), route: { name: 'network' } } as const;
const cli = { label: msg('Open CLI'), route: { name: 'cli' } } as const;
const runtime = { label: msg('Open Settings'), route: { name: 'settings', section: 'runtime' } } as const;
const networkSettings = { label: msg('Open Settings'), route: { name: 'settings', section: 'network' } } as const;

export const HELP_SECTIONS: HelpSection[] = [
  {
    label: msg('Get started'),
    heading: msg('Your first node'),
    intro: msg('Fund your devnet wallet, choose where the node runs, then set its prices.'),
    guides: [
      {
        title: msg('Fund your app wallet'),
        points: [
          msg('Open Wallet and choose Receive to copy your devnet address or show its QR code.'),
          msg('Budget at least 1 tDVPN and 0.06 devnet SOL for each node.'),
          msg('The app locks 1 tDVPN, sends 0.05 SOL to the node and leaves 0.01 SOL as a buffer.'),
        ],
        action: wallet,
      },
      {
        title: msg('Choose where the node runs'),
        points: [
          [msg('Deploy locally'), msg('Run a node in Docker on a computer you can keep online.')],
          [msg('Deploy via SSH'), msg('Run a node on a remote Linux server you can manage over SSH.')],
          [msg('Many cloud servers'), msg('Prepare up to 1,000 deployment rows in one batch across your servers.')],
        ],
        action: myNodes,
      },
      {
        title: msg('Host on this computer'),
        points: [
          msg('Start Docker Desktop on Windows or macOS, or Docker Engine on Linux.'),
          msg('Use Network to check incoming connections. Forward the full TCP and UDP range or set up a relay.'),
          msg('Keep Docker running. The first suggested port is 20000. This computer supports three local nodes.'),
        ],
        action: thisComputer,
      },
      {
        title: msg('Host on a cloud server'),
        points: [
          msg('Use a Linux server and sign in over SSH as root or a passwordless sudo user.'),
          msg('Open the full TCP and UDP range in the provider’s firewall. The suggested first port is 41000.'),
          msg('Choose Test connection before funding. Deployment installs Docker automatically when it’s needed.'),
        ],
        action: cloudServer,
      },
      {
        title: msg('Host on many cloud servers'),
        points: [
          msg('Enter or paste each server’s host, SSH user, SSH port, node name and first node port.'),
          msg('Run Test all SSH first. Batches over 20 rows require a private RPC endpoint.'),
          msg('Fund the selected rows. By default, 10 deployments can run in parallel, one per host.'),
        ],
        action: { label: msg('Open Many cloud servers'), route: { name: 'deploy-ssh-batch' } },
      },
      {
        title: msg('Set node prices'),
        points: [
          msg('Set three tDVPN prices for data per GB, connection time per hour and provider leases per hour.'),
          msg('Enter prices from 0.000001 to 1,000,000,000 tDVPN, with up to six decimal places.'),
          msg('Use Edit pricing on the node. The app restarts it and publishes the prices on-chain.'),
        ],
        action: myNodes,
      },
    ],
  },
  {
    label: msg('Protocols & ports'),
    heading: msg('Protocols and ports'),
    intro: msg('Choose how users connect and which ports to open for your node.'),
    guides: [
      {
        title: msg('Serve several protocols on one node'),
        points: [
          msg('On the deploy form, choose from WireGuard, AmneziaWG, V2Ray, Xray, OpenVPN and Hysteria2 for the node.'),
          msg('One bond covers the node. Users connect through any enabled protocol their app supports.'),
          msg('Use the prebuilt node image version 0.3.8 or later to enable more than one protocol.'),
        ],
        action: thisComputer,
      },
      {
        title: msg('The main protocol'),
        points: [
          msg('Choose a main protocol when your node offers two or more connection options to users.'),
          msg('Older client apps use the main protocol when they connect to your node.'),
          msg('Newer apps can choose any listed protocol when they connect. Availability depends on the user’s client app.'),
        ],
        action: thisComputer,
      },
      {
        title: msg('How many ports a node uses'),
        points: [
          msg('Reserve five consecutive ports for a single-protocol node. Use the first port as the base.'),
          msg('Multiple protocols use one API port plus one per service. V2Ray and Xray use three each.'),
          msg('All six use 11 ports. Keep the full ranges separate on the same host.'),
        ],
        action: thisComputer,
      },
      {
        title: msg('Change a node’s protocols'),
        points: [
          msg('Open the node’s Protocols settings. Select the protocols to offer and choose the main one.'),
          msg('Keep the first port. Check the new range and open any extra ports in the firewall.'),
          msg('Choose Apply protocols to restart, update the image if needed and check the listing.'),
        ],
        action: myNodes,
      },
      {
        title: msg('HNS resolver'),
        points: [
          msg('With the resolver on, the node answers all its users’ DNS lookups: the usual domains through Cloudflare DNS (1.1.1.1), Handshake names from the Handshake blockchain.'),
          msg('The first sync downloads about 210 MB of block headers, then about 1 MB an hour. Memory: about 160 MB during the first sync, then about 20 MB.'),
          msg('Give the resolver a few minutes to sync before trying a Handshake name over VPN.'),
        ],
        action: myNodes,
      },
      {
        title: msg('Several protocols are refused'),
        points: [
          msg('Multiple protocols require the prebuilt node image. Use version 0.3.8 or later for deployment.'),
          msg('Open Settings → Node runtime and select the prebuilt image before trying the deployment again.'),
          msg('Choose just one protocol on the deploy form if you need to build the image from source.'),
        ],
        action: runtime,
      },
    ],
  },
  {
    label: msg('Node operations'),
    heading: msg('Running a node'),
    intro: msg('Open a node in My Nodes to test it, collect revenue and keep it listed.'),
    guides: [
      {
        title: msg('Test a connection'),
        points: [
          [msg('Test node'), msg('Start a paid session on the host and pass traffic through the tunnel.')],
          [msg('Test from here'), msg('For a remote node, check its reachability from this computer over the internet.')],
          msg('Both use the main protocol. In CLI, run nodes.test <id> --service <protocol> for another.'),
        ],
        action: myNodes,
      },
      {
        title: msg('Get test escrow back'),
        points: [
          msg('Each paid connection test locks 0.2 tDVPN and spends a small part of that amount.'),
          msg('The rest can return after the payment channel has been closing for two hours.'),
          msg('Keep the app open for automatic recovery. In Wallet, use Reclaim test escrow to retry it.'),
        ],
        action: wallet,
      },
      {
        title: msg('Withdraw revenue'),
        points: [
          msg('Choose Redeem now on a node to settle payment vouchers that have not yet been collected.'),
          msg('Choose Withdraw on that node after settlement to send its available revenue to your wallet.'),
          msg('Choose Claim all in My Nodes or Earnings to withdraw from every eligible node.'),
        ],
        action: myNodes,
      },
      {
        title: msg('Read the Earnings page'),
        points: [
          [msg('Not collected yet'), msg('These vouchers represent payments the node still needs to collect.')],
          [msg('Ready to withdraw'), msg('Settled revenue is available to send. Withdrawn shows revenue already sent to your wallet.')],
          [msg('Earned'), msg('Recorded revenue after fees includes removed nodes. Stripes show totals recorded after a gap.')],
        ],
        action: earnings,
      },
      {
        title: msg('P2P payments and subscriptions'),
        points: [
          [msg('P2P payments'), msg('Users pay the node directly for data transferred or for time connected to it.')],
          [msg('Subscriptions'), msg('Providers pay nodes they lease. A provider pays once per node even across several plans.')],
          msg('Share your node address with a provider to ask about joining its plan.'),
        ],
        action: earnings,
      },
      {
        title: msg('Read the Usage page'),
        points: [
          [msg('Data served'), msg('Both directions count, including tests and some overhead. One GB is a billion bytes.')],
          [msg('Connected time'), msg('Adds session time across users. Two users connected for an hour count as two hours.')],
          [msg('Leased time'), msg('Time a provider reserves, including time with no users connected.')],
        ],
        action: usage,
      },
      {
        title: msg('How users are counted'),
        points: [
          msg('Each known wallet counts once across all selected nodes. A plus sign marks unidentified sessions.'),
          msg('New users first connected in this period. Returning users have a session recorded before it.'),
          msg('Connected now uses the last reading. An idle session can stay open for 15 minutes.'),
        ],
        action: usage,
      },
      {
        title: msg('How usage is paid'),
        points: [
          [msg('Subscriptions'), msg('A provider covers the connection when users connect through its subscription plan.')],
          [msg('Direct payments'), msg('Users pay by data with P2P (per GB) or by time with P2P (hourly).')],
          [msg('Not reported'), msg('An image update may identify payment types for older sessions the node still records.')],
        ],
        action: usage,
      },
      {
        title: msg('Inspect and renew a listing'),
        points: [
          [msg('Re-list'), msg('Renew the on-chain listing. A running node normally renews it before the 24-hour expiry.')],
          [msg('Inspect'), msg('Check the on-chain listing, signed metadata and TLS certificate against the node’s expected values.')],
          msg('A stopped node can stay listed until expiry. Users cannot connect while it is stopped.'),
        ],
        action: myNodes,
      },
      {
        title: msg('Restart, stop and start nodes'),
        points: [
          msg('Restart one node to bring it back online. The app can update its prebuilt image during restart.'),
          msg('Stop a single node to pause service and keep its data. Choose Start to resume.'),
          msg('Use Start all or Stop all in My Nodes to manage your fleet.'),
        ],
        action: myNodes,
      },
      {
        title: msg('Read a node’s logs'),
        points: [
          msg('Open the node’s Settings tab and expand Container logs to see recent output from the node.'),
          msg('Choose Export beside the logs, then select plain text, a log file or structured JSON.'),
          msg('Open Activity for related events, including deployments, node changes, wallet transfers and connection tests.'),
        ],
        action: myNodes,
      },
      {
        title: msg('On-chain hardware specs'),
        points: [
          msg('During deployment the node signs a public memo with its reported CPU, cores and memory.'),
          msg('Open On-Chain Specs to see your local hardware snapshot and the fields recorded in the memo.'),
          msg('If hardware changes, open the node and choose Publish specs to update the memo.'),
        ],
        action: { label: msg('Open On-Chain Specs'), route: { name: 'on-chain-specs' } },
      },
    ],
  },
  {
    label: msg('Removing nodes'),
    heading: msg('Removing a node'),
    intro: msg('Follow removal on the node page until the bond and remaining funds return to your wallet.'),
    guides: [
      {
        title: msg('What Remove node does'),
        points: [
          msg('The app redeems outstanding vouchers and stops the container when the node’s host is reachable.'),
          msg('It closes the node on-chain, then waits for the bond to become available for withdrawal.'),
          msg('It withdraws the bond and transfers the node wallet’s remaining funds to your app wallet.'),
        ],
        action: myNodes,
      },
      {
        title: msg('When the bond comes back'),
        points: [
          msg('On devnet, the bond unlocks about one hour after the node is closed on-chain.'),
          msg('Keep the app open to finish automatically. If you quit, removal resumes when you reopen it.'),
          msg('After it unlocks, choose Withdraw bond on the node page to run that step manually.'),
        ],
        action: myNodes,
      },
      {
        title: msg('Removing a node from a retired server'),
        points: [
          msg('Use Continue without the server or Skip server cleanup only if the server is gone for good.'),
          msg('The app signs using local Docker or a Linux helper set in Settings → Servers.'),
          msg('Uncollected vouchers are lost. Files and firewall rules on that host stay in place.'),
        ],
        action: { label: msg('Open Settings'), route: { name: 'settings', section: 'servers' } },
      },
      {
        title: msg('Retry server cleanup'),
        points: [
          msg('Open the node in My Nodes to see why server cleanup is still pending.'),
          msg('Use Reconnect to server if a login is required. Otherwise choose Retry cleanup.'),
          msg('If only server cleanup is left, the node is closed and its funds are back in your wallet.'),
        ],
        action: myNodes,
      },
    ],
  },
  {
    label: msg('Keys & recovery'),
    heading: msg('Wallet and node keys'),
    intro: msg('Your app wallet and each node have separate keys. Keep a backup of each.'),
    guides: [
      {
        title: msg('Back up your wallet and node keys'),
        points: [
          msg('Keep your wallet recovery phrase or original Solana key file somewhere private and offline.'),
          msg('Back up node keys separately. Local encrypted backups depend on this computer’s operating system keychain.'),
          msg('If secure storage is unavailable, the app blocks deployment before it moves funds for a node.'),
        ],
        action: wallet,
      },
      {
        title: msg('Find a node’s recovery phrase'),
        points: [
          msg('Save the node’s recovery phrase when the app shows it after deployment is complete.'),
          msg('To find it later, choose Recovery phrase on the node. Wallet-derived keys show Node key.'),
          msg('Keep the backup private. Anyone who has the node key can control its bond and revenue.'),
        ],
        action: myNodes,
      },
      {
        title: msg('Recover nodes on a new computer'),
        points: [
          msg('Restore the same wallet on your new computer using its recovery phrase or key file.'),
          msg('Choose Recover nodes in My Nodes. The app checks wallet history for nodes it funded.'),
          msg('In Restore access, select the server and enter its SSH login to manage the node.'),
        ],
        action: myNodes,
      },
      {
        title: msg('Reconnect servers after a restart'),
        points: [
          msg('In My Nodes, choose Connect server or Connect multiple servers and enter the SSH login for each host.'),
          msg('Select Remember login on this computer to reconnect automatically after you restart the app.'),
          msg('In Settings → Servers, review saved logins or forget one you no longer use.'),
        ],
        action: myNodes,
      },
      {
        title: msg('Send tokens'),
        points: [
          msg('Open Wallet, select App wallet, then choose Send to start a transfer from that wallet.'),
          msg('Enter the recipient’s Solana devnet address and the tDVPN or SOL amount. A memo is optional.'),
          msg('Choose Review transfer, check the recipient’s address and amount, then choose Confirm and send.'),
        ],
        action: wallet,
      },
      {
        title: msg('Remove local app data'),
        points: [
          msg('Back up your wallet and node keys. Finish removal for any nodes you plan to retire.'),
          msg('Quit the app before deleting its data folder. The folder holds your encrypted local backups.'),
          msg('Find sentinel-node-manager-solana in %APPDATA% on Windows, ~/Library/Application Support on macOS, or ~/.config on Linux.'),
        ],
        action: wallet,
      },
    ],
  },
  {
    label: msg('Automation'),
    heading: msg('Command line and agents'),
    intro: msg('Use the command-line interface (CLI) to run or automate common Node Manager tasks.'),
    guides: [
      {
        title: msg('The built-in CLI'),
        points: [
          msg('Open CLI and try nodes.list to list nodes or wallet.refreshBalance to update your balance.'),
          msg('Select a command in the list to insert its usage, then fill in any required arguments.'),
          msg('Use the up and down arrow keys to bring back a command you entered earlier.'),
        ],
        action: cli,
      },
      {
        title: msg('RPC endpoints and fees'),
        points: [
          msg('Open Settings → Network to check that your configured Solana RPC endpoints respond before deploying.'),
          msg('Add a private endpoint for batches over 20 rows. Public endpoints have lower request limits.'),
          msg('Use the priority fee setting when transactions are slow to confirm because the network is busy.'),
        ],
        action: networkSettings,
      },
      {
        title: msg('Use PowerShell, scripts or an AI agent'),
        points: [
          msg('Start the CLI server from the CLI page. Connections come from this computer only.'),
          msg('Windows uses a named pipe. The CLI page opens an already connected PowerShell session.'),
          msg('On macOS and Linux use the socket shown here. One client can run commands at a time.'),
        ],
        command: '~/.sentinel-node-manager-solana/cli.sock',
        action: cli,
      },
      {
        title: msg('Deploy from a command'),
        points: [
          msg('Use the SSH deployment example below. Replace the host and key path with your own values.'),
          msg('Pass --service for one protocol or --protocols for several. Add --hns to enable the Handshake resolver.'),
          msg('Use deploy.status to check deployment progress after the command returns a job ID.'),
        ],
        command: 'deploy.start --target remote --moniker my-node --gb 0.002 --hr 0.001 --protocols wireguard,v2ray --port 41000 --ssh-host 192.0.2.10 --ssh-key-file <path>',
        action: cli,
      },
    ],
  },
  {
    label: msg('Network rules'),
    heading: msg('Devnet rules and limits'),
    intro: msg('The Sentinel program sets these values on Solana devnet. The app reads them before deployment.'),
    guides: [
      {
        title: msg('Bond and protocol fee'),
        points: [
          [msg('Bond'), msg('A node locks at least 1 tDVPN. Reclaim the bond after removing it.')],
          [msg('Protocol fee'), msg('The program takes 2% of user payments. Earnings reports show amounts after this fee.')],
          [msg('Unbonding'), msg('The bond unlocks one hour after the on-chain close. The app then withdraws it.')],
        ],
        action: myNodes,
      },
      {
        title: msg('Devnet only'),
        points: [
          msg('Node Manager connects to the Solana devnet test network for deployments, payments and wallet transfers.'),
          msg('Use tDVPN and devnet SOL. Both are test tokens with no real value.'),
          msg('The program’s fees and limits can change before mainnet. The app reads the current values before deployment.'),
        ],
        action: networkSettings,
      },
      {
        title: msg('Listing and payment timers'),
        points: [
          [msg('Listing'), msg('A listing lasts 24 hours. Running nodes normally renew before the listing expires.')],
          [msg('Re-list'), msg('Use it from the node page to renew the listing before the next automatic renewal.')],
          [msg('Payment channels'), msg('Closing starts a two-hour wait before remaining funds in the channel can return.')],
        ],
        action: myNodes,
      },
      {
        title: msg('Where the node software comes from'),
        points: [
          msg('The app downloads the image for x86_64 or arm64 and verifies its SHA-256 checksum before loading it.'),
          msg('Open Settings → Node runtime to build a node image from a local source folder.'),
          msg('Choose the prebuilt image when a node needs to serve more than one protocol.'),
        ],
        action: runtime,
      },
    ],
  },
  {
    label: msg('Troubleshooting'),
    heading: msg('Find the problem'),
    intro: msg('Find the symptom you see in Node Manager and follow the checks.'),
    guides: [
      {
        title: msg('Nobody can reach the node on this computer'),
        points: [
          msg('Open Network to see where inbound connections stop and check forwarding on your routers.'),
          msg('If your provider shares a public IP across customers, ask for a dedicated public IP.'),
          msg('Use a relay or cloud server if users cannot reach this computer directly over the internet.'),
        ],
        action: network,
      },
      {
        title: msg('What a relay does'),
        points: [
          msg('Users connect to a relay’s public address. WireGuard carries traffic back to your local node.'),
          msg('You pay for the relay server. Keep it online so users can connect through it.'),
          msg('The node and its private key stay on this computer while the relay forwards connections.'),
        ],
        action: network,
      },
      {
        title: msg('Docker is unreachable'),
        points: [
          msg('Start Docker Desktop on Windows or macOS, or start Docker Engine if you use Linux.'),
          msg('Refresh Manage Docker once the engine is ready so the app can check its state.'),
          msg('If Desktop is stuck, Force-quit Docker stops local nodes and shuts down WSL on Windows.'),
        ],
        action: { label: msg('Open Manage Docker'), route: { name: 'manage-docker' } },
      },
      {
        title: msg('Deployment appears stuck'),
        points: [
          msg('Check the latest deployment log line. The first deployment can take time to download the image.'),
          msg('Open Activity to see whether the app recorded a failure and read the error details.'),
          msg('If you cancel, follow progress and check whether it recovered the funds it sent.'),
        ],
        action: { label: msg('Open Activity'), route: { name: 'activity' } },
      },
      {
        title: msg('The server login fails'),
        points: [
          msg('Check the host, port and username. Use root or a user with passwordless sudo access.'),
          msg('If the server rejects authentication, check that the password or SSH key matches the chosen user.'),
          msg('Choose Test connection to verify the login and ports before funding a new node.'),
        ],
        action: cloudServer,
      },
      {
        title: msg('Ports overlap another node'),
        points: [
          msg('Read the error to find the node and the port range that conflicts with yours.'),
          msg('Choose a first port that leaves room for the entire range displayed in the deploy form.'),
          msg('Open the new range in the firewall so users can reach the replacement ports.'),
        ],
        action: network,
      },
      {
        title: msg('What node statuses mean'),
        points: [
          msg('Online means the node answers. Listed means it is discoverable, with public reachability still unverified.'),
          msg('Starting means the node is booting. Checking means the app is waiting for a status reading.'),
          [msg('Stopped'), msg('Use Start to run it again. It keeps its data while it’s stopped.')],
        ],
        action: myNodes,
      },
      {
        title: msg('What removal statuses mean'),
        points: [
          [msg('Removing'), msg('Open the node to see the current removal step and any errors blocking progress.')],
          [msg('Closed'), msg('The on-chain node can no longer earn. Choose Remove to finish clearing its entry.')],
          [msg('Removed'), msg('The app has finished removing the node. Look in Activity to review the events.')],
        ],
        action: myNodes,
      },
      {
        title: msg('Node warnings and what to do'),
        points: [
          [msg('Node down'), msg('The node is not answering. Try Restart, then check its ports.')],
          [msg('Server off'), msg('The node comes back by itself as soon as the server is on.')],
          [msg('Waiting for Docker'), msg('Start Docker locally. The app can bring the node back once Docker responds again.')],
        ],
        action: myNodes,
      },
      {
        title: msg('Listing and connectivity warnings'),
        points: [
          [msg('Not listed'), msg('The node answers. Restart it to make its on-chain listing discoverable again.')],
          [msg('Users cannot connect'), msg('Check the public route and required ports in Network to restore access.')],
          [msg('Relay not connected'), msg('Open Network and choose Repair to check the relay server and restore connectivity.')],
        ],
        action: network,
      },
      {
        title: msg('Checking and deployment alerts'),
        points: [
          [msg("Can't check"), msg('The last status check failed. Wait for the app to check again.')],
          [msg('Deploy failed'), msg('Read the error in Activity. Remove the failed node to recover its remaining funds.')],
          [msg('Public port not tested'), msg('In the node’s Network tab, test the first public TCP port.')],
        ],
        action: myNodes,
      },
      {
        title: msg('Not enough funds'),
        points: [
          msg('Budget at least 1 tDVPN and 0.06 devnet SOL for every node you plan to deploy.'),
          msg('Check how many batch rows your wallet can fund before the app starts sending funds.'),
          msg('Reduce the number of selected rows or add funds before you start the batch.'),
        ],
        action: wallet,
      },
      {
        title: msg('A listed node is unreachable'),
        points: [
          msg('Run Inspect on the node. For cloud nodes, use Test from here to try a paid connection.'),
          msg('Allow the node’s full TCP and UDP port range in the host firewall.'),
          msg('Check router forwarding for a local node or the provider firewall for a cloud node.'),
        ],
        action: myNodes,
      },
      {
        title: msg('Export diagnostics for support'),
        points: [
          msg('Choose Export diagnostics from Help and pick where to save the ZIP on this computer.'),
          msg('The ZIP includes build details, redacted settings, RPC usage, and your wallet’s node and test records.'),
          msg('Review the ZIP before sharing. It can include up to 50 recent wallet events.'),
        ],
        action: { label: msg('Export diagnostics'), exportDiagnostics: true },
      },
    ],
  },
];
