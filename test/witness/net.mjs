import { execFileSync } from 'node:child_process';

export const INTERNET = '10.90.0.1';
export const SECOND = '10.90.0.2';
const BRIDGE = 'wwbr0';

const run = (command, args, input) => execFileSync(command, args, { input, stdio: ['pipe', 'pipe', 'pipe'], timeout: 20000 }).toString();
const ip = (...args) => run('ip', args);
const inside = (ns, ...args) => run('ip', ['netns', 'exec', ns, ...args]);
const nft = (ns, rules) => run('ip', ['netns', 'exec', ns, 'nft', '-f', '-'], rules);
const attempt = (command, args) => { try { run(command, args); } catch (error) { console.log('note: ' + command + ' ' + args.join(' ') + ' failed: ' + String(error.stderr || error.message).trim()); } };

export const createInternet = () => {
  ip('link', 'add', BRIDGE, 'type', 'bridge');
  ip('addr', 'add', INTERNET + '/24', 'dev', BRIDGE);
  ip('addr', 'add', SECOND + '/24', 'dev', BRIDGE);
  ip('link', 'set', BRIDGE, 'up');
  attempt('sysctl', ['-w', 'net.bridge.bridge-nf-call-iptables=0']);
  attempt('iptables', ['-I', 'FORWARD', '-i', BRIDGE, '-o', BRIDGE, '-j', 'ACCEPT']);
  attempt('iptables', ['-I', 'INPUT', '-i', BRIDGE, '-j', 'ACCEPT']);
};

const namespace = (name) => {
  ip('netns', 'add', name);
  inside(name, 'ip', 'link', 'set', 'lo', 'up');
};

const configure = (ns, device, address) => {
  inside(ns, 'ip', 'addr', 'add', address, 'dev', device);
  inside(ns, 'ip', 'link', 'set', device, 'up');
};

const uplink = (ns, device, index) => {
  const outer = 'ww' + index + 'o';
  ip('link', 'add', outer, 'type', 'veth', 'peer', 'name', device, 'netns', ns);
  ip('link', 'set', outer, 'master', BRIDGE);
  ip('link', 'set', outer, 'up');
};

export const createHost = (name, index, nat) => {
  const ns = 'ww-' + name;
  const publicAddress = '10.90.0.' + (10 + index);
  namespace(ns);
  if (nat === 'none') {
    uplink(ns, 'eth0', index);
    configure(ns, 'eth0', publicAddress + '/24');
    inside(ns, 'ip', 'route', 'add', 'default', 'via', INTERNET);
    return { name, ns, router: null, publicAddress, nat };
  }
  const router = 'ww-r' + name;
  const lan = '192.168.' + (100 + index);
  namespace(router);
  uplink(router, 'wan', index);
  configure(router, 'wan', publicAddress + '/24');
  ip('link', 'add', 'lan', 'netns', router, 'type', 'veth', 'peer', 'name', 'eth0', 'netns', ns);
  configure(router, 'lan', lan + '.1/24');
  configure(ns, 'eth0', lan + '.2/24');
  inside(ns, 'ip', 'route', 'add', 'default', 'via', lan + '.1');
  inside(router, 'sysctl', '-qw', 'net.ipv4.ip_forward=1');
  nft(router, `
table ip nat {
  chain postrouting { type nat hook postrouting priority 100; oifname "wan" masquerade ${nat === 'symmetric' ? 'fully-random' : ''}; }
}
table ip filter {
  chain input { type filter hook input priority 0; iifname "wan" ct state new drop; }
  chain forward { type filter hook forward priority 0; iifname "wan" ct state new drop; }
}
`);
  return { name, ns, router, publicAddress, nat };
};

const forwardTable = (name, ...drops) => ['table ip ' + name + ' {', 'chain forward {', 'type filter hook forward priority -10;', ...drops, '}', '}', ''].join('\n');

export const blockUdp = (host) => nft(host.router, forwardTable('blockudp', 'meta l4proto udp drop;'));
export const unblockUdp = (host) => inside(host.router, 'nft', 'delete', 'table', 'ip', 'blockudp');

export const blockBetween = (a, b) => {
  for (const [from, to] of [[a, b], [b, a]]) {
    nft(from.router, forwardTable('blockpeer', 'ip daddr ' + to.publicAddress + ' drop;', 'ip saddr ' + to.publicAddress + ' drop;'));
  }
};

const devices = (host) => [[host.ns, 'eth0'], ...(host.router ? [[host.router, 'lan']] : [])];

export const degrade = (host, netem) => {
  for (const [ns, device] of devices(host)) inside(ns, 'tc', 'qdisc', 'replace', 'dev', device, 'root', 'netem', ...netem.split(' '));
};

export const heal = (host) => {
  for (const [ns, device] of devices(host)) attempt('ip', ['netns', 'exec', ns, 'tc', 'qdisc', 'del', 'dev', device, 'root']);
};
