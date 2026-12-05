import dns from 'node:dns';

const lookup = dns.lookup;
dns.lookup = (host, ...rest) => lookup(host.endsWith('.internal') ? '127.0.0.1' : host, ...rest);
