import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const BIN = fileURLToPath(new URL('../bin/lark-bridge', import.meta.url));

function runCli(args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [BIN, ...args], {
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

function fakeRunApi(handler) {
  return new Promise((resolve) => {
    const server = createServer((req, res) => {
      let body = '';
      req.setEncoding('utf8');
      req.on('data', (chunk) => {
        body += chunk;
      });
      req.on('end', () => {
        let parsed = {};
        try {
          parsed = body ? JSON.parse(body) : {};
        } catch {
          parsed = {};
        }
        const out = handler(req.url, parsed);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(out));
      });
    });
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({ server, url: `http://127.0.0.1:${port}` });
    });
  });
}

test('CLI relay ask：批量 --to/--message 发给 run API 并输出结果', async () => {
  const received = [];
  const { server, url } = await fakeRunApi((path, body) => {
    received.push({ path, body });
    return {
      ok: true,
      results: body.asks.map((ask) => ({ peer: ask.peer, ok: true, answer: `answer:${ask.message}` })),
    };
  });
  try {
    const res = await runCli(
      ['relay', 'ask', '--to', 'bot2', '--message', '验证一', '--to', 'bot3', '--message', '验证二', '--json'],
      { LARK_BRIDGE_RUN_URL: url, LARK_BRIDGE_RUN_TOKEN: 'run-token' },
    );
    assert.equal(res.code, 0, res.stderr);
    assert.equal(received.length, 1);
    assert.equal(received[0].path, '/relay/ask');
    assert.equal(received[0].body.token, 'run-token');
    assert.deepEqual(received[0].body.asks, [
      { peer: 'bot2', message: '验证一' },
      { peer: 'bot3', message: '验证二' },
    ]);
    const output = JSON.parse(res.stdout);
    assert.equal(output.results[1].answer, 'answer:验证二');
  } finally {
    server.close();
  }
});

test('CLI peers：列出可协作 bot 名称', async () => {
  const { server, url } = await fakeRunApi((path, body) => {
    assert.equal(path, '/peers');
    assert.equal(body.token, 'run-token');
    return { ok: true, peers: [{ name: 'bot2', openId: 'ou_b2' }, { name: 'bot3', openId: 'ou_b3' }] };
  });
  try {
    const res = await runCli(['peers'], { LARK_BRIDGE_RUN_URL: url, LARK_BRIDGE_RUN_TOKEN: 'run-token' });
    assert.equal(res.code, 0, res.stderr);
    assert.equal(res.stdout.trim(), 'bot2\nbot3');
  } finally {
    server.close();
  }
});

test('CLI relay ask：缺少 env 明确报错', async () => {
  const env = { ...process.env };
  delete env.LARK_BRIDGE_RUN_URL;
  delete env.LARK_BRIDGE_RUN_TOKEN;
  const res = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [BIN, 'relay', 'ask', '--to', 'bot2', '--message', 'hi'], {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stderr }));
  });
  assert.equal(res.code, 1);
  assert.ok(res.stderr.includes('LARK_BRIDGE_RUN_URL'));
});
