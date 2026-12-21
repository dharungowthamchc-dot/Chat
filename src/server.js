import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createChatApp } from './app.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const certsDir = path.resolve(__dirname, '../../certs');

function loadHttpsOptions() {
  if (process.env.USE_HTTPS === 'false' || process.env.RENDER) {
    return null;
  }
  const keyPath = process.env.SSL_KEY_PATH || path.join(certsDir, 'localhost.key');
  const certPath = process.env.SSL_CERT_PATH || path.join(certsDir, 'localhost.crt');
  const caPath = path.join(certsDir, 'whatschat-ca.crt');
  if (fs.existsSync(keyPath) && fs.existsSync(certPath)) {
    const leafPem = fs.readFileSync(certPath, 'utf8');
    const caPem = fs.existsSync(caPath) ? fs.readFileSync(caPath, 'utf8') : '';
    return {
      key: fs.readFileSync(keyPath),
      cert: caPem ? `${leafPem}\n${caPem}` : leafPem,
    };
  }
  return null;
}

function getLanIps() {
  const result = [];
  for (const list of Object.values(os.networkInterfaces())) {
    if (!list) continue;
    for (const addr of list) {
      if (addr.family === 'IPv4' && !addr.internal && !addr.address.startsWith('169.254.')) {
        result.push(addr.address);
      }
    }
  }
  return result;
}

const httpsOptions = loadHttpsOptions();
const PORT = Number(
  httpsOptions ? process.env.HTTPS_PORT || process.env.PORT || 3443 : process.env.PORT || 3000
);
const { server, store, isHttps } = createChatApp({ httpsOptions });
const scheme = isHttps ? 'https' : 'http';

server.listen(PORT, '0.0.0.0', () => {
  console.log(`WhatsChat Node.js + Socket.IO (${scheme.toUpperCase()}) listening on:`);
  console.log(`  Local: ${scheme}://localhost:${PORT}`);
  for (const ip of getLanIps()) {
    console.log(`  LAN:   ${scheme}://${ip}:${PORT}`);
  }
});

let redirectServer = null;
if (isHttps && process.env.HTTP_REDIRECT !== 'false') {
  const httpPort = Number(process.env.HTTP_REDIRECT_PORT || 3000);
  redirectServer = http.createServer((req, res) => {
    const rawHost = String(req.headers.host || 'localhost').split(':')[0] || 'localhost';
    const target = `https://${rawHost}:${PORT}${req.url || '/'}`;
    res.writeHead(302, { Location: target });
    res.end();
  });
  redirectServer.on('error', () => {
    // Port may already be in use by a separate HTTP process; ignore safely
    redirectServer = null;
  });
  redirectServer.listen(httpPort, '0.0.0.0', () => {
    console.log(`  HTTP -> HTTPS redirect listening on port ${httpPort} -> ${PORT}`);
  });
}

function shutdown() {
  store.persistNow();
  redirectServer?.close();
  server.close(() => {
    process.exit(0);
  });
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
