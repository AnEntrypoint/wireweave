import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPortPrediction, predictPorts } from '../src/port-predict.js';

const srflx = (port, ip = '203.0.113.7', foundation = '842163049') => 'candidate:' + foundation + ' 1 udp 1677729535 ' + ip + ' ' + port + ' typ srflx raddr 0.0.0.0 rport 0';
const portsOf = (lines) => lines.map((l) => Number(l.split(' ')[5]));

test('ports that go up in steps are named ahead, one port or random ports name nothing', () => {
  const steps = createPortPrediction();
  assert.deepEqual(steps.note(srflx(40000)), []);
  assert.deepEqual(steps.note(srflx(40000)), []);
  assert.deepEqual(portsOf(steps.note(srflx(40002))).slice(0, 3), [40004, 40006, 40008]);
  const one = createPortPrediction();
  one.note(srflx(40000));
  assert.deepEqual(one.note(srflx(40001, '198.51.100.9')), []);
  const random = createPortPrediction();
  random.note(srflx(1200));
  assert.deepEqual(random.note(srflx(61000)), []);
  const old = createPortPrediction();
  old.note(srflx(40000));
  assert.deepEqual(old.note(srflx(40001, '203.0.113.7', '0')), []);
});

test('the predicted candidates reach the connection and are bounded', () => {
  const added = [];
  const pc = { addIceCandidate: (c) => { added.push(c.candidate); return Promise.resolve(); } };
  predictPorts(pc);
  for (let port = 40000; port < 40200; port += 1) pc.addIceCandidate({ candidate: srflx(port), sdpMid: '0', sdpMLineIndex: 0 });
  assert.ok(added.length > 200 && added.length <= 200 + 48);
});
