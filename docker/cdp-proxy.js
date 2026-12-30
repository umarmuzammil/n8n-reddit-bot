const http = require('http');
const net = require('net');

const listenPort = Number(process.env.CDP_PROXY_PORT || 9223);
const targetHost = process.env.CDP_TARGET_HOST || '127.0.0.1';
const targetPort = Number(process.env.CDP_TARGET_PORT || 9222);

function rewriteBody(body, publicHost) {
  return body
    .replaceAll(`localhost:${targetPort}`, publicHost)
    .replaceAll(`127.0.0.1:${targetPort}`, publicHost);
}

const server = http.createServer((req, res) => {
  const publicHost = req.headers.host || `localhost:${listenPort}`;
  const headers = { ...req.headers, host: `localhost:${targetPort}` };

  const proxyReq = http.request({
    host: targetHost,
    port: targetPort,
    path: req.url,
    method: req.method,
    headers,
  }, (proxyRes) => {
    const chunks = [];
    proxyRes.on('data', (chunk) => chunks.push(chunk));
    proxyRes.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const body = rewriteBody(raw, publicHost);
      const responseHeaders = { ...proxyRes.headers };
      delete responseHeaders['content-length'];
      res.writeHead(proxyRes.statusCode || 200, responseHeaders);
      res.end(body);
    });
  });

  proxyReq.on('error', (error) => {
    res.writeHead(502, { 'content-type': 'text/plain' });
    res.end(error.message);
  });

  req.pipe(proxyReq);
});

server.on('upgrade', (req, socket, head) => {
  const target = net.connect(targetPort, targetHost, () => {
    const headers = { ...req.headers, host: `localhost:${targetPort}` };
    const headerLines = Object.entries(headers).map(([key, value]) => `${key}: ${value}`);
    target.write(`${req.method} ${req.url} HTTP/${req.httpVersion}\r\n${headerLines.join('\r\n')}\r\n\r\n`);
    if (head.length > 0) target.write(head);
    socket.pipe(target);
    target.pipe(socket);
  });

  target.on('error', () => socket.destroy());
  socket.on('error', () => target.destroy());
});

server.listen(listenPort, '0.0.0.0', () => {
  console.log(`CDP proxy listening on 0.0.0.0:${listenPort} -> ${targetHost}:${targetPort}`);
});
