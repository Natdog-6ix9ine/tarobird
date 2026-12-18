const net = require('node:net');
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  const [options, host] = Array.isArray(args[0]) ? args[0] : args;
  const target = typeof options === 'object' ? options.host : typeof host === 'string' ? host : undefined;
  const port = typeof options === 'object' ? options.port : options;
  const inference = process.env.TAROBIRD_S0_INFERENCE === 'deepseek' && target === 'api.deepseek.com' && Number(port) === 443;
  if (target && !inference && !['127.0.0.1', '::1', 'localhost'].includes(target)) {
    throw new Error('S0: non-loopback TCP disabled');
  }
  return connect.apply(this, args);
};
