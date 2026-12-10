#!/usr/bin/env node
// amcp — agent CLI over the MCP Android phone RPC.
// Uses this repo's own bridge client, so every call goes through the same
// RpcDispatcher as the MCP tools: the session veil shows for UI methods and
// unlock_device uses the PIN stored in-app.
//
// Usage: node scripts/amcp.mjs <method> ['{"param":...}']
// URL resolution: AMCP_URL env, else the phone's current Wi-Fi IP via adb
// (the IP drifts; adb over Tailscale does not).
import { AndroidClient } from '../bridge/client.js';
import { execSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';

function resolveUrl() {
  if (process.env.AMCP_URL) return process.env.AMCP_URL;
  const out = execSync('adb -s 100.114.8.13:5555 shell ip -4 addr show wlan0 2>/dev/null '
    + '|| adb shell ip -4 addr show wlan0', { encoding: 'utf8' });
  const ip = /inet (\d+\.\d+\.\d+\.\d+)/.exec(out)?.[1];
  if (!ip) throw new Error('cannot resolve phone Wi-Fi IP via adb; set AMCP_URL');
  return `http://${ip}:8765`;
}

function resolveToken() {
  if (process.env.AMCP_TOKEN) return process.env.AMCP_TOKEN;
  const cfg = readFileSync(`${homedir()}/.hermes/config.yaml`, 'utf8');
  const token = /ANDROID_MCP_TOKEN:\s*([0-9a-f]{40,})/.exec(cfg)?.[1];
  if (!token) throw new Error('ANDROID_MCP_TOKEN not found in ~/.hermes/config.yaml');
  return token;
}

const [method, paramsJson = '{}'] = process.argv.slice(2);
if (!method) {
  console.error('usage: amcp.mjs <method> [paramsJson]');
  process.exit(2);
}
const client = new AndroidClient({ url: resolveUrl(), token: resolveToken(), timeoutMs: 30000 });
try {
  const result = await client.call(method, JSON.parse(paramsJson));
  console.log(JSON.stringify(result));
} catch (error) {
  console.error(`amcp error: ${error.message}`);
  process.exit(1);
}
