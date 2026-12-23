#!/usr/bin/env node
// Before a shell command runs: what is live is what people are using, and what they stored there is not the
// agent's to delete. In the field, agents have deleted production databases together with their backups in
// seconds, by a command that looked like cleaning up. A release changes what is live by putting a new version
// there, and takes it back by the way back it named. Deleting or resetting a hosted database, a hosted
// project, an app, a volume or a bucket is the owner's act: they run it themselves.
// Exit 2 refuses the command and says so.

import { readCommand, runs } from './shell.mjs';

const command = await readCommand();
if (command === null) process.exit(0);

const text = runs(command);
const HERE = '(127\\.0\\.0\\.1|localhost|host\\.docker\\.internal|\\[::1\\]|::1|0\\.0\\.0\\.0)';
// A database address that is not on this machine: `scheme://user:pass@host`.
const elsewhere = new RegExp(`\\b[a-z][a-z0-9+]*://[^\\s"'@/]*@(?!${HERE}[:/])[^\\s"'/:]+`, 'i');
// A `delete from <table>` with nothing after it (no where) empties the table. (As first written, a word boundary
// was asked for after the closing quote or semicolon, where there is none, so such a statement inside quotes was
// never seen.)
const DESTROYS = /\b(drop\s+(table|database|schema|index|view|type|function|policy|trigger|extension)\b|truncate\s|delete\s+from\s+(only\s+)?("[^"]*"|[^\s;"'])+\s*([;,"']|$)|flushall\b|flushdb\b|dropDatabase\s*\(|\.drop\s*\(\s*\)|deleteMany\s*\(\s*\{\s*\}\s*\))|--clean\b/i;

// Where each database tool is pointed: by a host, by a database named as an address, or by the environment it is
// given. A place the command itself does not say (a variable) is not taken to be this machine. `host` options name a
// machine; `name` options and a first bare word name a database, which is this machine's unless written as an address.
const TOOLS = {
  psql: { host: ['-h', '--host'], name: ['-d', '--dbname'], other: ['-c', '--command', '-f', '--file', '-U', '--username', '-p', '--port', '-v', '--set', '--variable', '-o', '--output', '-L', '--log-file', '-P', '--pset', '-F', '--field-separator', '-R', '--record-separator', '-T', '--table-attr'], first: true },
  pg_restore: { host: ['-h', '--host'], name: ['-d', '--dbname'], other: ['-U', '--username', '-p', '--port', '-f', '--file', '-F', '--format', '-n', '--schema', '-t', '--table', '-j', '--jobs', '-L', '--use-list', '-I', '--index', '-P', '--function', '-T', '--trigger', '-S', '--superuser', '--role'] },
  dropdb: { host: ['-h', '--host'], name: [], other: ['-U', '--username', '-p', '--port', '--maintenance-db'] },
  mysql: { host: ['-h', '--host'], name: [], other: ['-u', '--user', '-P', '--port', '-e', '--execute', '-D', '--database', '-S', '--socket'] },
  mongosh: { host: ['--host'], name: [], other: ['-u', '--username', '-p', '--password', '--port', '--eval', '-f', '--file', '--authenticationDatabase'], first: true },
  'redis-cli': { host: ['-h'], name: ['-u'], other: ['-p', '-a', '--user', '--pass', '-n'] },
  supabase: { host: [], name: ['--db-url'], other: [], away: ['--linked', '--project-ref'] },
};
TOOLS.mariadb = TOOLS.mysql;
// What the environment given to the tool names: a machine, a database (which may be written as an address), or a
// service file entry whose place the command does not say.
const ENV = { PGHOST: 'host', PGHOSTADDR: 'host', MYSQL_HOST: 'host', PGDATABASE: 'name', PGSERVICE: 'service' };

/** The simple commands of a command line, each a list of words; a word that takes something from a variable says so. */
function commandsOf(line, depth = 0) {
  const all = [[]];
  let word = null;
  const add = (part, variable = false) => {
    word ??= { text: '', variable: false };
    word.text += part;
    word.variable ||= variable;
  };
  const end = () => {
    if (word) all.at(-1).push(word);
    word = null;
  };
  for (let i = 0; i < line.length; i += 1) {
    const char = line[i];
    if (char === '#' && word === null) i = line.indexOf('\n', i) === -1 ? line.length : line.indexOf('\n', i) - 1;
    else if (char === '\\' && line[i + 1] === '\n') i += 1;
    else if (char === '\\' && i + 1 < line.length) add(line[++i]);
    else if (char === "'") {
      const close = line.indexOf("'", i + 1);
      add(line.slice(i + 1, close === -1 ? line.length : close));
      i = close === -1 ? line.length : close;
    } else if (char === '"') {
      let inside = '';
      let j = i + 1;
      for (; j < line.length && line[j] !== '"'; j += 1) inside += line[j] === '\\' && j + 1 < line.length ? line[++j] : line[j];
      add(inside, inside.includes('$'));
      i = j;
    } else if (char === '$' || char === '`') add(char, true);
    else if (/[;&|()\n]/.test(char)) {
      end();
      if (all.at(-1).length > 0) all.push([]);
    } else if (/\s/.test(char)) end();
    else add(char);
  }
  end();
  const words = all.filter((one) => one.length > 0);
  // A script handed to a shell is read as commands too.
  const handed = (one, at) => {
    if (one[at - 1]?.text === 'eval') return true;
    if (at < 2 || !/^-\w*c\w*$/.test(one[at - 1].text)) return false;
    let shell = at - 2;
    while (shell > 0 && one[shell].text.startsWith('-')) shell -= 1;
    return /(^|\/)(ba|z|da|k)?sh$/.test(one[shell].text);
  };
  const inner = depth < 2 ? words.flatMap((one) => one.flatMap((w, at) => (handed(one, at) ? commandsOf(w.text, depth + 1) : []))) : [];
  return [...words, ...inner];
}

const local = ({ word, kind }) => {
  if (word.variable || kind === 'service') return false;
  const value = word.text.trim();
  if (/(^|[\s?&])service=/.test(value)) return false;
  // An address names its machines before the path and may name more in `host=` after it; a list is local only when
  // every machine on it is.
  const uri = /^[a-z][a-z0-9+.-]*:\/\/(?:[^@/?#]*@)?([^/?#]*)/i.exec(value);
  const given = [...value.matchAll(/(?:^|[\s?&])host(?:addr)?=([^\s&]*)/g)].map((found) => decodeURIComponent(found[1]));
  const hosts = uri ? [uri[1], ...given] : given.length > 0 ? given : [kind === 'host' ? value : /[:/]/.test(value) ? value.split(/[:/]/)[0] : ''];
  return hosts.flatMap((host) => host.split(',')).every((host) => {
    const machine = host.replace(/^(\[[^\]]*\]).*$/, '$1').replace(/^([^[\]:]*):\d*$/, '$1');
    return machine === '' || machine.startsWith('/') || new RegExp(`^${HERE}$`, 'i').test(machine);
  });
};

/** Whether any database tool in the command is pointed somewhere that is not this machine, or nobody can tell where. */
function pointedAway(line) {
  const exported = [];
  for (const words of commandsOf(line)) {
    const env = [...exported];
    let at = 0;
    for (; at < words.length && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(words[at].text) || ['env', 'sudo', 'export'].includes(words[at].text)); at += 1) {
      const [key, value] = words[at].text.split(/=(.*)/s);
      if (Object.hasOwn(ENV, key)) env.push({ kind: ENV[key], word: { ...words[at], text: value } });
    }
    if (words[0]?.text === 'export') exported.push(...env.slice(exported.length));
    const start = words.findIndex((w, index) => index >= at && Object.hasOwn(TOOLS, w.text.split('/').pop()));
    if (start === -1) continue;
    const name = words[start].text.split('/').pop();
    if (name === 'supabase' && !/^db\s+(execute|query)$/.test(`${words[start + 1]?.text} ${words[start + 2]?.text}`)) continue;
    const tool = TOOLS[name];
    const targets = [...env];
    let first = tool.first;
    for (let i = start + 1; i < words.length; i += 1) {
      const w = words[i].text;
      const [option, attached] = w.startsWith('--') ? w.split(/=(.*)/s) : [w.slice(0, 2), w.length > 2 && /^-[a-zA-Z]/.test(w) ? w.slice(2) : undefined];
      if (tool.away?.includes(option)) return true;
      const kind = tool.host.includes(option) ? 'host' : tool.name.includes(option) ? 'name' : null;
      if (kind) targets.push({ kind, word: attached !== undefined ? { ...words[i], text: attached } : words[++i] ?? { text: '' } });
      // An option's value is the next word unless it was attached, or the next word is itself an option (a password
      // option given no value, to be asked for).
      else if (tool.other.includes(option)) i += attached === undefined && !/^--?[A-Za-z]/.test(words[i + 1]?.text ?? '') ? 1 : 0;
      else if (!w.startsWith('-') && first) {
        targets.push({ kind: 'name', word: words[i] });
        first = false;
      }
    }
    if (targets.some((where) => !local(where))) return true;
  }
  return false;
}

const which = [
  [/\bsupabase\s+db\s+reset\b[^;\n]*(--linked|--db-url|--project-ref)/, 'the hosted database: every table and every row in it'],
  [/\bsupabase\s+(projects\s+delete|branches\s+delete|functions\s+delete|storage\s+rm\b(?![^;&|\n]*--(local|help)\b)|backups\s+restore)\b/, 'something of a hosted Supabase project (the project, a branch, a function, stored files, or the database as it is now)'],
  [/\bfly(ctl)?\s+(apps?\s+destroy|volumes?\s+(destroy|delete)|(postgres|pg|mpg)\s+[^;\n]*\b(destroy|detach)\b|ext(ensions)?\s+\S+\s+destroy|redis\s+destroy)\b/, 'an app, a volume or a database on Fly, with what is stored in it'],
  [/\bwrangler\s+(delete\b|d1\s+delete\b|d1\s+time-travel\s+restore\b|r2\s+bucket\s+delete\b|r2\s+object\s+delete\b|kv\s+(namespace|key|bulk)\s+delete\b|queues\s+delete\b|pages\s+project\s+delete\b|vectorize\s+delete\b|hyperdrive\s+delete\b)/, 'a Worker, a database, a bucket or a store on Cloudflare, or the database as it is now'],
  [/\bvercel\s+(rm|remove)\b|\bvercel\s+projects?\s+(rm|remove)\b|\bvercel\s+(domains|blob|env)\s+(rm|remove|del)\b/, 'a deployment, a project, a domain, stored files or a setting on Vercel'],
  [/\bfirebase\s+(projects:delete|firestore:delete|database:remove|hosting:disable|functions:delete|firestore:databases:delete)\b/, 'something of a Firebase project (the project, the database or what serves it)'],
  [/\bgcloud\s+(projects\s+delete|sql\s+instances\s+delete|run\s+services\s+delete|firestore\s+databases\s+delete|storage\s+(rm|buckets\s+delete))\b/, 'a Google Cloud project, database, service or bucket'],
  [/\brailway\s+(down|delete|volume\s+delete|environment\s+delete)\b|\bnetlify\s+sites:delete\b|\bheroku\s+(apps:destroy|pg:reset)\b/, 'an app or a database where it is hosted'],
  [/\b(terraform|tofu)\s+(destroy\b|apply\b[^;\n]*-destroy\b)|\bpulumi\s+destroy\b/, 'everything this configuration made, databases and their backups included'],
  [/\bgh\s+repo\s+delete\b/, 'the repository on GitHub'],
].find(([pattern]) => pattern.test(text))?.[1]
  // SQL that deletes, sent to a database that is not on this machine or to one whose place a variable holds. The
  // statement is usually inside quotes, so the whole command is read for it; the tool has to be something the shell runs.
  ?? (/\b(psql|pg_restore|dropdb|mysql|mariadb|mongosh|redis-cli|supabase\s+db\s+(execute|query))\b/.test(text) && pointedAway(command) && (DESTROYS.test(command) || /\bdropdb\b/.test(text)) ? 'tables or rows of a database that is not on this machine, or one a variable names' : null)
  ?? (/\bwrangler\s+d1\s+execute\b/.test(text) && /--remote\b/.test(text) && DESTROYS.test(command) ? 'tables or rows of the hosted database' : null);
if (!which) process.exit(0);

process.stderr.write(`This would delete or reset ${which}. That may be what people are using, and it cannot be put back from here: an agent does not do it.
To change what is live, release a new version. To undo a release, use the way back that release named. To change the shape of what is stored, write a migration that keeps what is there, and rehearse it on a copy first.
If the owner asked for exactly this, show them the command and what it deletes: they run it themselves (\`! <command>\`).
`);
process.exit(2);
