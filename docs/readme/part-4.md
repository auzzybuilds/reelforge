### WebSocket

Connect to `/ws` (optionally `/ws?jobId=ID` to subscribe to one job). On connect the server sends
`{ "type": "hello", name, version, time }`. Every job change (created, started, progress, retry,
terminal) is broadcast as `{ "type": "job", job: PublicJob }`. Clients can send
`{ "type": "subscribe", jobId: "ID" or null }` to change the filter and `{ "type": "ping" }` to get
`{ "type": "pong" }`. Slow clients that are not reading are skipped for progress updates (terminal
updates are always sent); the server pings every 30 s and drops dead sockets. Message size is capped
at 4 KiB, with at most 200 concurrent clients.

```js
const ws = new WebSocket('ws://127.0.0.1:4310/ws?jobId=' + id);
ws.onmessage = (event) => {
  const message = JSON.parse(event.data);
  if (message.type === 'job') console.log(message.job.status, message.job.progress.percent);
};
```
