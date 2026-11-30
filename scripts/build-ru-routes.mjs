// Run with the extracted v2fly/domain-list-community tree and server-country-cidr.csv.
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { domainToASCII, fileURLToPath } from 'node:url';

const [domainRoot, csvPath] = process.argv.slice(2);
if (!domainRoot || !csvPath) throw Error('Expected the domain-list-community directory and country CIDR CSV');
const out = fileURLToPath(new URL('../motor/data/', import.meta.url));
const suffix = new Set();
const exact = new Set();
const visited = new Set();

function include(name) {
  if (visited.has(name)) return;
  visited.add(name);
  for (const line of readFileSync(join(domainRoot, 'data', name), 'utf8').split(/\r?\n/)) {
    const [entry, ...attributes] = line.split('#')[0].trim().split(/\s+/);
    if (!entry) continue;
    const [kind, value] = entry.includes(':') ? entry.split(':') : ['domain', entry];
    if (kind === 'include' && !attributes.length) { include(value); continue; }
    if (!['domain', 'full'].includes(kind)) throw Error('Unsupported rule: ' + line);
    const host = domainToASCII(value.toLowerCase());
    if (!host) throw Error('Invalid host: ' + value);
    (kind === 'full' ? exact : suffix).add(host);
  }
}
include('category-ru');
function covered(host, includeSelf) {
  let parts = host.split('.');
  if (!includeSelf) parts.shift();
  while (parts.length) {
    if (suffix.has(parts.join('.'))) return true;
    parts.shift();
  }
  return false;
}
const csv = readFileSync(csvPath);
const networks = csv.toString().split(/\r?\n/).filter(line => line.endsWith(',RU')).map(line => line.split(',')[0]);
if (!suffix.has('ru') || !suffix.has('vk.com') || !networks.some(n => n.includes(':')) || networks.length < 1000)
  throw Error('Country data incomplete');
mkdirSync(out, { recursive: true });
function save(name, lines) { writeFileSync(join(out, name), lines.join('\n') + '\n'); }
save('ru-domains.txt', [...suffix].filter(host => !covered(host, false)).sort());
save('ru-hosts.txt', [...exact].filter(host => !covered(host, true)).sort());
save('ru-networks.txt', [...new Set(networks)]);
console.log('Country CSV SHA-256:', createHash('sha256').update(csv).digest('hex'));
