import { test } from 'node:test';
import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import http from 'node:http';
import { createPortMapper } from '../src/port-map.js';

const HOST = '127.0.0.1';
const LOCAL = { address: '192.168.1.50', port: 40000 };
const LIMIT = { timeout: 20000 };
const v4 = (ip) => Buffer.from(ip.split('.').map(Number));

const udpServer = async (t, handle) => {
  const socket = dgram.createSocket('udp4');
  const seen = [];
  socket.on('message', (message, from) => {
    seen.push(message);
    const reply = handle(message);
    if (reply) socket.send(reply, from.port, from.address);
  });
  await new Promise((resolve) => socket.bind(0, HOST, resolve));
  t.after(() => socket.close());
  return { port: socket.address().port, seen };
};

const pcpReply = (request, ip, port = 50000) => {
  const reply = Buffer.alloc(60);
  reply[0] = 2;
  reply[1] = 129;
  reply.writeUInt32BE(request.readUInt32BE(4), 4);
  request.copy(reply, 24, 24, 42);
  reply.writeUInt16BE(port, 42);
  reply.writeUInt16BE(0xffff, 54);
  v4(ip).copy(reply, 56);
  return reply;
};

const natPmpReply = (request, ip, port = 50001) => {
  if (request[0] !== 0) return Buffer.from([0, 128 | request[1], 0, 1, 0, 0, 0, 0]);
  const reply = Buffer.alloc(request[1] === 0 ? 12 : 16);
  reply[1] = 128 | request[1];
  if (request[1] === 0) v4(ip).copy(reply, 8);
  else {
    request.copy(reply, 8, 4, 6);
    reply.writeUInt16BE(port, 10);
    reply.writeUInt32BE(request.readUInt32BE(8), 12);
  }
  return reply;
};

const upnpRouter = async (t, { ip = '203.0.113.9', location, control = '/ctl', conflicts = 0 } = {}) => {
  const actions = [];
  let left = conflicts;
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      if (req.method === 'GET') return res.end('<root><device><serviceList><service><serviceType>urn:schemas-upnp-org:service:WANIPConnection:1</serviceType><controlURL>' + control + '</controlURL></service></serviceList></device></root>');
      const action = /#(\w+)"/.exec(req.headers.soapaction)[1];
      actions.push({ action, body });
      if (action === 'AddPortMapping' && left > 0) {
        left -= 1;
        res.statusCode = 500;
        return res.end('<errorCode>718</errorCode>');
      }
      res.end(action === 'GetExternalIPAddress' ? '<NewExternalIPAddress>' + ip + '</NewExternalIPAddress>' : '<ok/>');
    });
  });
  await new Promise((resolve) => server.listen(0, HOST, resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const url = location || 'http://' + HOST + ':' + server.address().port + '/desc.xml';
  const ssdp = await udpServer(t, () => Buffer.from('HTTP/1.1 200 OK\r\nLOCATION: ' + url + '\r\n\r\n'));
  return { actions, ssdp: { address: HOST, port: ssdp.port } };
};

const mapper = (t, options) => {
  const made = createPortMapper({ gateway: HOST, source: HOST, timeoutMs: 600, ...options });
  t.after(() => made.close());
  return made;
};

test('PCP maps once and close deletes the mapping with the same nonce', LIMIT, async (t) => {
  const router = await udpServer(t, (request) => pcpReply(request, '203.0.113.9'));
  const made = mapper(t, { natPmpPort: router.port });
  const expected = { ip: '203.0.113.9', port: 50000, via: 'pcp' };
  assert.deepEqual(await made.map(LOCAL), expected);
  assert.deepEqual(await made.map(LOCAL), expected);
  assert.equal(router.seen.length, 1);
  await made.close();
  assert.equal(router.seen.length, 2);
  assert.equal(router.seen[1].readUInt32BE(4), 0);
  assert.deepEqual(router.seen[1].subarray(24, 36), router.seen[0].subarray(24, 36));
  assert.equal(await made.map(LOCAL), null);
});

test('a NAT-PMP router refuses PCP and then maps', LIMIT, async (t) => {
  const router = await udpServer(t, (request) => natPmpReply(request, '203.0.113.9'));
  const made = mapper(t, { natPmpPort: router.port });
  assert.deepEqual(await made.map(LOCAL), { ip: '203.0.113.9', port: 50001, via: 'nat-pmp' });
  await made.close();
  const last = router.seen.at(-1);
  assert.equal(last[1], 1);
  assert.equal(last.readUInt32BE(8), 0);
});

test('a private external address is double NAT and gives nothing', LIMIT, async (t) => {
  const pcp = await udpServer(t, (request) => pcpReply(request, '100.64.0.2'));
  assert.equal(await mapper(t, { natPmpPort: pcp.port }).map(LOCAL), null);
  assert.equal(pcp.seen.at(-1).readUInt32BE(4), 0);
  const pmp = await udpServer(t, (request) => natPmpReply(request, '10.0.0.2'));
  assert.equal(await mapper(t, { natPmpPort: pmp.port }).map(LOCAL), null);
  assert.equal(pmp.seen.some((m) => m[0] === 0 && m[1] === 1), false);
});

test('UPnP maps after a port conflict and close deletes it', LIMIT, async (t) => {
  const silent = await udpServer(t, () => null);
  const router = await upnpRouter(t, { conflicts: 1 });
  const made = mapper(t, { natPmpPort: silent.port, ssdp: router.ssdp });
  const result = await made.map(LOCAL);
  assert.equal(result.via, 'upnp');
  assert.equal(result.ip, '203.0.113.9');
  assert.notEqual(result.port, LOCAL.port);
  await made.close();
  const last = router.actions.at(-1);
  assert.equal(last.action, 'DeletePortMapping');
  assert.ok(last.body.includes('<NewExternalPort>' + result.port + '</NewExternalPort>'));
  assert.equal(router.actions.filter((a) => a.action === 'DeletePortMapping').length, 1);
});

test('UPnP URLs on another host are never used', LIMIT, async (t) => {
  const silent = await udpServer(t, () => null);
  const away = await upnpRouter(t, { location: 'http://192.0.2.1/desc.xml' });
  assert.equal(await mapper(t, { natPmpPort: silent.port, ssdp: away.ssdp }).map(LOCAL), null);
  const control = await upnpRouter(t, { control: 'http://192.0.2.1/ctl' });
  assert.equal(await mapper(t, { natPmpPort: silent.port, ssdp: control.ssdp }).map(LOCAL), null);
  assert.deepEqual(control.actions, []);
});

test('replies with a wrong nonce or a short length are ignored, and silence is cached', LIMIT, async (t) => {
  const router = await udpServer(t, (request) => {
    if (request[0] !== 2) return Buffer.from([0, 128]);
    const reply = pcpReply(request, '203.0.113.9');
    reply[24] ^= 1;
    return reply;
  });
  const silent = await udpServer(t, () => null);
  const made = mapper(t, { natPmpPort: router.port, ssdp: { address: HOST, port: silent.port } });
  assert.equal(await made.map(LOCAL), null);
  const count = router.seen.length;
  assert.equal(await made.map(LOCAL), null);
  assert.equal(router.seen.length, count);
});

test('inputs that are not private IPv4 are never sent to the router', LIMIT, async (t) => {
  const router = await udpServer(t, () => null);
  const made = mapper(t, { natPmpPort: router.port });
  for (const address of ['203.0.113.9', 'fe80::1', 'host.local', '127.0.0.1', '172.32.0.1', undefined]) assert.equal(await made.map({ address, port: 40000 }), null);
  assert.equal(await made.map({ address: LOCAL.address, port: 0 }), null);
  assert.equal(await made.map(), null);
  assert.equal(router.seen.length, 0);
});

test('close ends an attempt that is still waiting', LIMIT, async (t) => {
  const router = await udpServer(t, () => null);
  const made = mapper(t, { natPmpPort: router.port });
  const pending = made.map(LOCAL);
  await made.close();
  assert.equal(await pending, null);
});
