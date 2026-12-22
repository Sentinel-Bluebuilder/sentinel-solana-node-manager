// ─── What `dvpnd init --role node` writes into a node folder (devnet image, shortened) ───

export const NODE_CONFIG = `country = 'US'
id = 'dbd14c111d963a16760e4891fdacea8404cf71954efdde08b39dfa75c9fc0fe7'
owner = '42tTD4uQeZ1PAeq4bUCCfPUzsZFRWnW4knCbyp9F1gBh'
service = 'wireguard'

[api]
addrs = ['192.168.1.183']
port = 20000

[prices]
channel_per_gb = 1000
channel_per_hour = 1000
lease_per_hour = 1000

[redeem]
threshold = 1

[sessions]
grace_bytes = 50000000
idle_timeout = 900000000000
`;

const inbounds = (): string => `api_port = 27224

[[inbounds]]
port = 41001
protocol = 'vless'
security = 'tls'
transport = 'ws'

[[inbounds]]
port = 41002
protocol = 'vmess'
security = 'tls'
transport = 'grpc'
`;

export const SERVICE_CONFIGS = {
  wireguard: 'listen_port = 41001\n',
  amneziawg: 'listen_port = 41001\n',
  openvpn: 'listen_port = 41001\n',
  hysteria2: 'auth_port = 27992\nlisten_port = 41001\n',
  v2ray: inbounds(),
  xray: inbounds(),
} as const;
